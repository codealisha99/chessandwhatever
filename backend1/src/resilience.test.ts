import assert from "node:assert/strict";
import { after, mock, test } from "node:test";
import { Game } from "./Game.ts";
import { parseTimeControl, TIME_CONTROLS } from "./protocol.ts";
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
