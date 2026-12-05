import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { Game } from "./Game.ts";
import { eloDelta } from "./elo.ts";
import { metrics } from "./metrics.ts";
import { parseClientMessage, parseTimeControl, TIME_CONTROLS } from "./protocol.ts";
import { closeRedis, rateLimited, redis } from "./redis.ts";

after(async () => {
  mock.timers.reset();
  redis.disconnect();
  await closeRedis().catch(() => undefined);
});

const AUDIT_TIME_CONTROLS: Array<{ category: string; id: string; initialMs: number; incrementMs: number }> = [
  { category: "Bullet", id: "1+0", initialMs: 60_000, incrementMs: 0 },
  { category: "Bullet", id: "2+1", initialMs: 120_000, incrementMs: 1_000 },
  { category: "Blitz", id: "3+0", initialMs: 180_000, incrementMs: 0 },
  { category: "Blitz", id: "3+2", initialMs: 180_000, incrementMs: 2_000 },
  { category: "Blitz", id: "5+0", initialMs: 300_000, incrementMs: 0 },
  { category: "Rapid", id: "10+0", initialMs: 600_000, incrementMs: 0 },
  { category: "Rapid", id: "15+10", initialMs: 900_000, incrementMs: 10_000 },
  { category: "Classical", id: "30+0", initialMs: 1_800_000, incrementMs: 0 },
];

test("all Bullet, Blitz, Rapid, and Classical time controls parse and initialize exact clocks and increments", () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const white = { id: "w1", username: "white", rating: 1200, games: 0 };
  const black = { id: "b1", username: "black", rating: 1200, games: 0 };

  for (const spec of AUDIT_TIME_CONTROLS) {
    assert.ok(TIME_CONTROLS.includes(spec.id), `TIME_CONTROLS missing ${spec.category} ${spec.id}`);
    const tc = parseTimeControl(spec.id);
    assert.ok(tc, `parseTimeControl returned null for ${spec.id}`);
    assert.equal(tc.initialMs, spec.initialMs, `${spec.id} initialMs mismatch`);
    assert.equal(tc.incrementMs, spec.incrementMs, `${spec.id} incrementMs mismatch`);

    const game = new Game({ white, black, tc }, () => undefined, () => undefined);
    game.start();
    const state = game.view("w1");
    assert.equal(state.tc, spec.id);
    assert.equal(state.clocks.white, spec.initialMs);
    assert.equal(state.clocks.black, spec.initialMs);
    assert.equal(state.clocks.firstMoveMs, 30_000);

    // First two plies do not decrement clocks
    mock.timers.tick(2_000);
    assert.equal(game.move("w1", { from: "e2", to: "e4" }), null);
    mock.timers.tick(2_000);
    assert.equal(game.move("b1", { from: "e7", to: "e5" }), null);
    assert.equal(game.remaining("white"), spec.initialMs);
    assert.equal(game.remaining("black"), spec.initialMs);

    // Third ply deducts elapsed think time and adds exact increment
    mock.timers.tick(1_500);
    assert.equal(game.move("w1", { from: "g1", to: "f3" }), null);
    assert.equal(game.remaining("white"), spec.initialMs - 1_500 + spec.incrementMs);
    game.dispose();
  }

  assert.equal(parseTimeControl("99+99"), null);
  assert.equal(parseTimeControl(""), null);
  mock.timers.reset();
});

test("rateLimited fails open gracefully when Redis throws an error", async () => {
  const originalMulti = redis.multi.bind(redis);
  redis.multi = (() => ({
    incr() { return this; },
    pexpire() { return this; },
    exec: async () => { throw new Error("ECONNREFUSED simulated redis outage"); },
  })) as unknown as typeof redis.multi;

  try {
    const blocked = await rateLimited("auth", "127.0.0.1", 20, 60_000);
    assert.equal(blocked, false);
  } finally {
    redis.multi = originalMulti;
  }
});

test("stageMove rollback restores exact board, FEN, clocks, and version on persistence failure", () => {
  const white = { id: "w1", username: "white", rating: 1200, games: 0 };
  const black = { id: "b1", username: "black", rating: 1200, games: 0 };
  const emitted: object[] = [];
  const game = new Game({ white, black, tc: parseTimeControl("5+0")! }, (m) => emitted.push(m), () => undefined);
  game.start();
  const initialSnap = game.snapshot();
  emitted.length = 0;

  const staged = game.stageMove("w1", { from: "e2", to: "e4" }, "cid-1");
  assert.equal(staged.kind, "staged");
  assert.equal(staged.version, 1);
  assert.equal(emitted.length, 0, "staged move must not emit before finalize()");

  // Simulate durable PostgreSQL commit failure -> rollback
  staged.rollback();
  assert.equal(game.moves.length, 0);
  assert.equal(game.version, initialSnap.version);
  assert.equal(game.snapshot().fen, initialSnap.fen);
  assert.equal(game.remaining("white"), initialSnap.clocks.white);
  assert.equal(emitted.length, 0);

  // Subsequent retry with same clientMoveId succeeds once DB recovers
  const retryStaged = game.stageMove("w1", { from: "e2", to: "e4" }, "cid-1");
  assert.equal(retryStaged.kind, "staged");
  retryStaged.finalize();
  assert.equal(game.moves.length, 1);
  assert.equal(emitted.length, 1);

  // Replaying same clientMoveId returns idempotent duplicate without adding a second ply
  const dup = game.stageMove("w1", { from: "e2", to: "e4" }, "cid-1");
  assert.equal(dup.kind, "duplicate");
  assert.equal(game.moves.length, 1);
  game.dispose();
});

test("parseClientMessage accepts optional clientMoveId and metrics exports Prometheus text", () => {
  const parsed = parseClientMessage(JSON.stringify({ type: "move", gameId: "g1", move: { from: "e2", to: "e4" }, clientMoveId: "req-123" }));
  assert.deepEqual(parsed, { type: "move", gameId: "g1", move: { from: "e2", to: "e4" }, clientMoveId: "req-123" });

  metrics.observe("move_validation_ms", 0.05);
  metrics.inc("moves_accepted_total", 1);
  const prom = metrics.toPrometheus({ ws_connections_active: 10 });
  assert.match(prom, /gambit_ws_connections_active 10/);
  assert.match(prom, /gambit_moves_accepted_total/);
  assert.match(prom, /gambit_move_validation_ms_p95/);
});

test("game.view exposes games count and isGuest flags so unrated guests are never shown as established ratings", () => {
  const white = { id: "g1", username: "Guest_123456", rating: 1200, games: 0, isGuest: true };
  const black = { id: "r1", username: "alice", rating: 1520, games: 24, isGuest: false };
  const game = new Game({ white, black, tc: parseTimeControl("5+0")! }, () => undefined, () => undefined);
  game.start();
  const view = game.view("g1");
  assert.equal(view.white.games, 0);
  assert.equal(view.white.isGuest, true);
  assert.equal(view.black.games, 24);
  assert.equal(view.black.isGuest, false);
  game.dispose();
});

test("provisional Elo (K=40 under 20 games) matches between guest and registered accounts and settles at 20 games", () => {
  // Game 1: 1200 vs 1200 -> win yields +20 (1220), loss yields -20 (1180)
  assert.equal(eloDelta(1200, 1200, 1, 0), 20);
  assert.equal(eloDelta(1200, 1200, 0, 0), -20);
  // Game 19 still provisional (K=40)
  assert.equal(eloDelta(1200, 1200, 1, 19), 20);
  // Game 20+ established (K=24 below 2400, K=16 at 2400+)
  assert.equal(eloDelta(1200, 1200, 1, 20), 12);
  assert.equal(eloDelta(2400, 2400, 1, 20), 8);
});
