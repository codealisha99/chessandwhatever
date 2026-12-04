import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { summarize } from "./lib/stats.mjs";
import { Game } from "../backend1/src/Game.ts";
import { parseTimeControl } from "../backend1/src/protocol.ts";
import { issueToken } from "../backend1/src/auth.ts";

const require = createRequire(import.meta.url);
const { Redis } = require("../backend1/node_modules/ioredis");
const pg = require("../backend1/node_modules/pg");
const { WebSocket } = require("../backend1/node_modules/ws");

const REDIS_URL = process.env.REDIS_URL ?? "redis://127.0.0.1:16379";
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gambit:gambit_bench_password@127.0.0.1:15432/gambit_bench";
const SERVER_HTTP = process.env.SERVER_HTTP ?? "http://127.0.0.1:18080";
const SERVER_WS = SERVER_HTTP.replace(/^http/, "ws") + "/ws";

const SAMPLES = Number(process.env.SAMPLES ?? 1000);

const OPENING_MOVES = [
  { from: "e2", to: "e4" }, { from: "e7", to: "e5" },
  { from: "g1", to: "f3" }, { from: "b8", to: "c6" },
  { from: "f1", to: "b5" }, { from: "a7", to: "a6" },
  { from: "b5", to: "a4" }, { from: "g8", to: "f6" },
  { from: "e1", to: "g1" }, { from: "f8", to: "e7" },
  { from: "f1", to: "e1" }, { from: "b7", to: "b5" },
  { from: "a4", to: "b3" }, { from: "d7", to: "d6" },
  { from: "c2", to: "c3" }, { from: "e8", to: "g8" },
];

async function measureMoveValidation() {
  const times = [];
  const tc = parseTimeControl("5+0");
  const w = { id: "w", username: "white", rating: 1200, games: 0 };
  const b = { id: "b", username: "black", rating: 1200, games: 0 };
  let collected = 0;
  while (collected < SAMPLES) {
    const game = new Game({ white: w, black: b, tc }, () => undefined, () => undefined);
    game.start();
    for (let i = 0; i < OPENING_MOVES.length && collected < SAMPLES; i++) {
      const uid = i % 2 === 0 ? "w" : "b";
      const t0 = performance.now();
      const err = game.move(uid, OPENING_MOVES[i]);
      const dt = performance.now() - t0;
      if (err) throw new Error(`Unexpected move error: ${err}`);
      times.push(dt);
      collected++;
    }
    game.dispose();
  }
  return summarize(times);
}

async function measureRedis() {
  const r = new Redis(REDIS_URL);
  const samplePayload = JSON.stringify({
    id: "benchGame1",
    status: "active",
    tc: { id: "5+0", initialMs: 300000, incrementMs: 0 },
    moves: Array.from({ length: 30 }, (_, i) => ({ san: "Nf3", from: "g1", to: "f3", clock: 290000 - i * 1000 })),
    fen: "r1bq1rk1/2ppbppp/p1n2n2/1p2p3/4P3/1BP2N2/PP1P1PPP/RNBQR1K1 w - - 1 9",
  });
  const pingTimes = [];
  const setTimes = [];
  const getTimes = [];
  const commitMultiTimes = [];

  for (let i = 0; i < SAMPLES; i++) {
    let t0 = performance.now();
    await r.ping();
    pingTimes.push(performance.now() - t0);

    t0 = performance.now();
    await r.set("bench:snap:1", samplePayload, "PX", 60000);
    setTimes.push(performance.now() - t0);

    t0 = performance.now();
    await r.get("bench:snap:1");
    getTimes.push(performance.now() - t0);

    t0 = performance.now();
    await r
      .multi()
      .set("bench:snap:1", samplePayload, "PX", 60000)
      .zadd("bench:live", 2400, "benchGame1")
      .set("bench:ug:w", "benchGame1", "PX", 60000)
      .set("bench:ug:b", "benchGame1", "PX", 60000)
      .publish("bench:ch:w", samplePayload)
      .publish("bench:ch:b", samplePayload)
      .publish("bench:ch:watch", samplePayload)
      .exec();
    commitMultiTimes.push(performance.now() - t0);
  }
  await r.del("bench:snap:1", "bench:live", "bench:ug:w", "bench:ug:b");
  await r.quit();
  return {
    pingMs: summarize(pingTimes),
    setSnapshotMs: summarize(setTimes),
    getSnapshotMs: summarize(getTimes),
    commitMultiMs: summarize(commitMultiTimes),
  };
}

async function measurePostgres() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
  const uid1 = randomUUID();
  const uid2 = randomUUID();
  const sid1 = randomUUID();
  const now = Date.now();
  await pool.query(
    `INSERT INTO users (id, username, password_hash, is_guest, created_at) VALUES ($1,$2,NULL,TRUE,$3),($4,$5,NULL,TRUE,$3)`,
    [uid1, `BenchW_${uid1.slice(0, 8)}`, now, uid2, `BenchB_${uid2.slice(0, 8)}`],
  );
  await pool.query(
    `INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ($1,$2,$3,$4)`,
    [sid1, uid1, now, now + 3600_000],
  );

  const findUserTimes = [];
  const sessionCheckTimes = [];
  const saveGameTimes = [];
  const dbSamples = Math.min(SAMPLES, 300);

  for (let i = 0; i < dbSamples; i++) {
    let t0 = performance.now();
    await pool.query(`SELECT id, username, rating, games, is_guest FROM users WHERE id = $1`, [uid1]);
    findUserTimes.push(performance.now() - t0);

    t0 = performance.now();
    await pool.query(`SELECT 1 FROM sessions WHERE id = $1 AND revoked_at IS NULL AND expires_at > $2`, [sid1, Date.now()]);
    sessionCheckTimes.push(performance.now() - t0);
  }

  for (let i = 0; i < 100; i++) {
    const gid = `bg_${randomUUID().slice(0, 12)}`;
    const t0 = performance.now();
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO games (id, white_id, black_id, white_rating, black_rating, white_delta, black_delta, tc, result, reason, pgn, moves, started_at, ended_at)
         VALUES ($1,$2,$3,1200,1200,16,-16,'5+0','1-0','resignation','1. e4 e5','[]'::jsonb,$4,$5)
         ON CONFLICT (id) DO NOTHING RETURNING id`,
        [gid, uid1, uid2, now, now + 5000],
      );
      await client.query(`UPDATE users SET rating = GREATEST(100, rating + $1), games = games + 1, wins = wins + 1 WHERE id = $2`, [16, uid1]);
      await client.query(`UPDATE users SET rating = GREATEST(100, rating + $1), games = games + 1, losses = losses + 1 WHERE id = $2`, [-16, uid2]);
      await client.query("COMMIT");
    } finally {
      client.release();
    }
    saveGameTimes.push(performance.now() - t0);
  }

  await pool.query(`DELETE FROM games WHERE white_id = $1`, [uid1]);
  await pool.query(`DELETE FROM users WHERE id IN ($1, $2)`, [uid1, uid2]);
  await pool.end();
  return {
    findUserByIdMs: summarize(findUserTimes),
    isSessionActiveMs: summarize(sessionCheckTimes),
    saveFinishedGameTxMs: summarize(saveGameTimes),
  };
}

async function measureWsAndMoves() {
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 });
  const users = [];
  const now = Date.now();
  for (let i = 0; i < 2; i++) {
    const uid = randomUUID();
    const sid = randomUUID();
    await pool.query(`INSERT INTO users (id, username, password_hash, is_guest, created_at) VALUES ($1,$2,NULL,TRUE,$3)`, [
      uid,
      `LatP${i}_${uid.slice(0, 6)}`,
      now,
    ]);
    await pool.query(`INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ($1,$2,$3,$4)`, [sid, uid, now, now + 3600_000]);
    users.push({ id: uid, token: issueToken(uid, sid) });
  }
  await pool.end();

  const ticketTimes = [];
  const wsConnectTimes = [];
  const pingRttTimes = [];
  const gameInitTimes = [];
  const moveAckTimes = [];
  const moveOppDeliveryTimes = [];

  async function openClient(u) {
    const t0 = performance.now();
    const res = await fetch(`${SERVER_HTTP}/api/auth/ticket`, {
      method: "POST",
      headers: { Authorization: `Bearer ${u.token}` },
    });
    const json = await res.json();
    ticketTimes.push(performance.now() - t0);
    const ticket = json.data.ticket;

    const w0 = performance.now();
    const ws = new WebSocket(`${SERVER_WS}?ticket=${encodeURIComponent(ticket)}`);
    const waiters = [];
    const queue = [];
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      const recvAt = performance.now();
      const idx = waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const [w] = waiters.splice(idx, 1);
        w.resolve({ msg, recvAt });
      } else {
        queue.push({ msg, recvAt });
      }
    });
    await new Promise((resolve, reject) => {
      ws.once("open", resolve);
      ws.once("error", reject);
    });
    wsConnectTimes.push(performance.now() - w0);
    const waitFor = (pred, timeout = 10000) => {
      const idx = queue.findIndex((x) => pred(x.msg));
      if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("timeout")), timeout);
        waiters.push({ pred, resolve: (v) => { clearTimeout(timer); resolve(v); } });
      });
    };
    await waitFor((m) => m.type === "hello");
    return { ws, waitFor, send: (m) => ws.send(JSON.stringify(m)) };
  }

  // Measure 50 ticket + WS connect cycles
  for (let i = 0; i < 40; i++) {
    const c = await openClient(users[0]);
    c.ws.close();
  }

  // Open persistent pair for ping + game init + move delivery measurements
  const c1 = await openClient(users[0]);
  const c2 = await openClient(users[1]);

  // 50 ping -> pong RTT samples paced at ~11 msg/s (staying under per-socket RATE_PER_SEC=12 flood guard)
  for (let i = 0; i < 50; i++) {
    const t0 = performance.now();
    c1.send({ type: "ping", t: t0 });
    const { recvAt } = await c1.waitFor((m) => m.type === "pong");
    pingRttTimes.push(recvAt - t0);
    await new Promise((r) => setTimeout(r, 90));
  }

  // 10 full games x 16 plies = 160 move delivery samples (paced at ~10 msg/s per socket)
  for (let g = 0; g < 10; g++) {
    const g0 = performance.now();
    c1.send({ type: "queue", tc: "5+0" });
    c2.send({ type: "queue", tc: "5+0" });
    const [gs1, gs2] = await Promise.all([
      c1.waitFor((m) => m.type === "game_state"),
      c2.waitFor((m) => m.type === "game_state"),
    ]);
    gameInitTimes.push(Math.max(gs1.recvAt, gs2.recvAt) - g0);
    const gameId = gs1.msg.game.id;
    const white = gs1.msg.game.you === "white" ? c1 : c2;
    const black = gs1.msg.game.you === "white" ? c2 : c1;

    for (let ply = 0; ply < OPENING_MOVES.length; ply++) {
      const mover = ply % 2 === 0 ? white : black;
      const opp = ply % 2 === 0 ? black : white;
      const sendAt = performance.now();
      mover.send({ type: "move", gameId, move: OPENING_MOVES[ply] });
      const [ack, deliv] = await Promise.all([
        mover.waitFor((m) => m.type === "move" && m.ply === ply + 1),
        opp.waitFor((m) => m.type === "move" && m.ply === ply + 1),
      ]);
      moveAckTimes.push(ack.recvAt - sendAt);
      moveOppDeliveryTimes.push(deliv.recvAt - sendAt);
      await new Promise((r) => setTimeout(r, 50));
    }

    white.send({ type: "resign", gameId });
    await Promise.all([
      white.waitFor((m) => m.type === "game_over"),
      black.waitFor((m) => m.type === "game_over"),
    ]);
    await new Promise((r) => setTimeout(r, 120));
  }

  c1.ws.close();
  c2.ws.close();

  return {
    ticketIssuanceMs: summarize(ticketTimes),
    wsConnectMs: summarize(wsConnectTimes),
    wsPingPongRttMs: summarize(pingRttTimes),
    gameInitMs: summarize(gameInitTimes),
    moveSenderAckMs: summarize(moveAckTimes),
    moveOpponentDeliveryMs: summarize(moveOppDeliveryTimes),
  };
}

const result = {
  testName: "micro_latency_breakdown",
  timestamp: new Date().toISOString(),
  environment: "local-staging-docker-redis7-postgres17",
  moveValidationMs: await measureMoveValidation(),
  redis: await measureRedis(),
  postgres: await measurePostgres(),
  websocketAndGame: await measureWsAndMoves(),
};

console.log(JSON.stringify(result, null, 2));
