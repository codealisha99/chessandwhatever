import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { sleep } from "./lib/stats.mjs";
import { issueToken } from "../backend1/src/auth.ts";

const require = createRequire(import.meta.url);
const pg = require("../backend1/node_modules/pg");
const { Chess } = require("../backend1/node_modules/chess.js");
const { WebSocket } = require("../backend1/node_modules/ws");

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://gambit:gambit_bench_password@127.0.0.1:15432/gambit_bench";
const SERVER_HTTP = process.env.SERVER_HTTP ?? "http://127.0.0.1:18080";
const SERVER_WS = SERVER_HTTP.replace(/^http/, "ws") + "/ws";

async function provisionUsers(pool, count) {
  const users = [];
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const uid = randomUUID();
    const sid = randomUUID();
    await pool.query(`INSERT INTO users (id, username, password_hash, is_guest, created_at) VALUES ($1,$2,NULL,TRUE,$3)`, [
      uid,
      `SecU${i}_${uid.slice(0, 6)}`,
      now,
    ]);
    await pool.query(`INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES ($1,$2,$3,$4)`, [
      sid,
      uid,
      now,
      now + 24 * 3600_000,
    ]);
    users.push({ id: uid, sid, token: issueToken(uid, sid) });
  }
  return users;
}

async function getTicket(token) {
  const r = await fetch(`${SERVER_HTTP}/api/auth/ticket`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

async function connectClient(user, explicitTicket) {
  const ticket = explicitTicket ?? (await getTicket(user.token)).json.data.ticket;
  const ws = new WebSocket(`${SERVER_WS}?ticket=${encodeURIComponent(ticket)}`);
  const msgs = [];
  const waiters = [];
  let closeCode = null;
  let closeReason = null;
  ws.on("message", (raw) => {
    const msg = JSON.parse(raw.toString());
    msgs.push(msg);
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
  });
  ws.on("close", (code, reason) => {
    closeCode = code;
    closeReason = reason?.toString() ?? "";
  });
  await new Promise((resolve, reject) => {
    ws.once("open", resolve);
    ws.once("error", reject);
    ws.once("unexpected-response", (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
  });
  const waitFor = (pred, timeoutMs = 5000) => {
    const existing = msgs.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
      waiters.push({ pred, resolve, reject, timer });
    });
  };
  await waitFor((m) => m.type === "hello");
  return {
    ws,
    msgs,
    get closeCode() { return closeCode; },
    get closeReason() { return closeReason; },
    send: (m) => ws.send(JSON.stringify(m)),
    waitFor,
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };
}

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
const users = await provisionUsers(pool, 6);
const checks = [];

function record(name, category, passed, details) {
  checks.push({ name, category, passed, details });
  console.error(`  [${passed ? "PASS" : "FAIL"}] (${category}) ${name}: ${JSON.stringify(details)}`);
}

try {
  // 1. Unauthenticated WS connection rejected
  const unauthStatus = await new Promise((resolve) => {
    const ws = new WebSocket(SERVER_WS);
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.once("open", () => { ws.close(); resolve(101); });
    ws.once("error", () => resolve(0));
  });
  record("Unauthenticated WebSocket upgrade rejected", "security", unauthStatus === 401, { statusCode: unauthStatus });

  // 2. Forged JWT rejected on HTTP & WS
  const forged = "eyJzdWIiOiJmYWtlIiwiZXhwIjo5OTk5OTk5OTk5OTk5fQ.badsignature";
  const forgedHttp = await getTicket(forged);
  const forgedWsStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`${SERVER_WS}?token=${encodeURIComponent(forged)}`);
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.once("open", () => { ws.close(); resolve(101); });
    ws.once("error", () => resolve(0));
  });
  record("Forged JWT rejected on HTTP and WebSocket", "security", forgedHttp.status === 401 && forgedWsStatus === 401, {
    httpStatus: forgedHttp.status,
    wsStatus: forgedWsStatus,
  });

  // 3. Single-use ticket replay prevented
  const t1 = (await getTicket(users[0].token)).json.data.ticket;
  const cFirst = await connectClient(users[0], t1);
  const replayStatus = await new Promise((resolve) => {
    const ws = new WebSocket(`${SERVER_WS}?ticket=${encodeURIComponent(t1)}`);
    ws.once("unexpected-response", (_req, res) => resolve(res.statusCode));
    ws.once("open", () => { ws.close(); resolve(101); });
    ws.once("error", () => resolve(0));
  });
  cFirst.close();
  record("Single-use WebSocket ticket replay rejected", "security", replayStatus === 401, { replayStatus });

  // 4. Revoked session rejected
  const revUser = users[5];
  await fetch(`${SERVER_HTTP}/api/auth/logout`, { method: "POST", headers: { Authorization: `Bearer ${revUser.token}` } });
  const afterLogoutTicket = await getTicket(revUser.token);
  record("Revoked session rejected after logout", "security", afterLogoutTicket.status === 401, { status: afterLogoutTicket.status });

  // 5-10. Live game state consistency, concurrency, replay & cross-game isolation
  const whiteA = await connectClient(users[0]);
  const whiteB = await connectClient(users[0]); // second concurrent socket for same White user!
  const black = await connectClient(users[1]);
  const intruder = await connectClient(users[2]);

  whiteA.send({ type: "create_room", tc: "5+0", color: "white" });
  const lobby = await whiteA.waitFor((m) => m.type === "lobby" && m.room?.code);
  black.send({ type: "join_room", code: lobby.room.code });
  const [gsW, gsB] = await Promise.all([
    whiteA.waitFor((m) => m.type === "game_state"),
    black.waitFor((m) => m.type === "game_state"),
  ]);
  const gameId = gsW.game.id;

  // Concurrent conflicting moves from two sockets of White simultaneously (e2->e4 vs d2->d4)
  whiteA.send({ type: "move", gameId, move: { from: "e2", to: "e4" } });
  whiteB.send({ type: "move", gameId, move: { from: "d2", to: "d4" } });
  // Also replay the same move 5 times rapidly
  for (let i = 0; i < 5; i++) {
    whiteA.send({ type: "move", gameId, move: { from: "e2", to: "e4" } });
  }
  await sleep(400);
  const ply1Moves = black.msgs.filter((m) => m.type === "move");
  const rejectedCount = whiteA.msgs.filter((m) => m.type === "move_rejected").length + whiteB.msgs.filter((m) => m.type === "move_rejected").length;
  record(
    "Concurrent conflicting & replayed moves produce exactly 1 accepted ply and 0 duplicates",
    "consistency",
    ply1Moves.length === 1 && rejectedCount >= 5,
    { acceptedMovesCount: ply1Moves.length, firstSan: ply1Moves[0]?.move?.san, rejectedCount },
  );

  // Moving opponent's pieces & illegal moves rejected
  const prevLen = ply1Moves.length;
  black.send({ type: "move", gameId, move: { from: "a2", to: "a3" } }); // White's pawn!
  black.send({ type: "move", gameId, move: { from: "e7", to: "e4" } }); // Illegal pawn jump!
  await sleep(300);
  const afterIllegal = black.msgs.filter((m) => m.type === "move").length;
  const blackRejects = black.msgs.filter((m) => m.type === "move_rejected").map((m) => m.reason);
  record(
    "Opponent piece moves and illegal chess moves rejected server-side",
    "consistency",
    afterIllegal === prevLen && blackRejects.length >= 2,
    { movesAfterIllegal: afterIllegal, rejectReasons: blackRejects },
  );

  // Cross-game isolation: Intruder (non-participant) attempts move, resign, abort, chat
  intruder.send({ type: "move", gameId, move: { from: "e7", to: "e5" } });
  intruder.send({ type: "resign", gameId });
  intruder.send({ type: "abort", gameId });
  intruder.send({ type: "chat", gameId, text: "unauthorized injection" });
  await sleep(300);
  const intruderMutations =
    black.msgs.filter((m) => m.type === "move").length !== prevLen ||
    black.msgs.some((m) => m.type === "game_over") ||
    black.msgs.some((m) => m.type === "chat");
  record("Cross-game isolation blocks non-participant moves, resign, abort, and chat", "security", !intruderMutations, {
    intruderCausedMutation: intruderMutations,
  });

  // Malformed JSON & oversized payload (> 8 KiB)
  intruder.ws.send("{not valid json!!!");
  await sleep(200);
  const malformedErr = intruder.msgs.some((m) => m.type === "error" && /malformed/i.test(m.message));
  const bigClient = await connectClient(users[3]);
  bigClient.ws.send("x".repeat(16 * 1024));
  await sleep(300);
  record("Malformed messages rejected and oversized (>8 KiB) payload disconnects client", "security", malformedErr && bigClient.closeCode === 1009, {
    malformedErr,
    oversizedCloseCode: bigClient.closeCode,
  });

  // Play legal continuation & checkmate (Fool's mate or normal game + resign) and verify Chess FEN vs DB history!
  const expectedLine = [
    { c: black, mv: { from: "e7", to: "e5" } },
    { c: whiteA, mv: { from: "g1", to: "f3" } },
    { c: black, mv: { from: "b8", to: "c6" } },
    { c: whiteA, mv: { from: "f1", to: "c4" } },
    { c: black, mv: { from: "g8", to: "f6" } },
  ];
  for (let i = 0; i < expectedLine.length; i++) {
    expectedLine[i].c.send({ type: "move", gameId, move: expectedLine[i].mv });
    await black.waitFor((m) => m.type === "move" && m.ply === i + 2);
  }
  whiteA.send({ type: "resign", gameId });
  const over = await black.waitFor((m) => m.type === "game_over");
  await sleep(500);

  // Verify PostgreSQL record matches independent chess.js replay
  const dbGame = await pool.query(`SELECT id, moves, pgn, result, reason FROM games WHERE id = $1`, [gameId]);
  const storedMoves = dbGame.rows[0]?.moves ?? [];
  const verifier = new Chess();
  for (const m of storedMoves) verifier.move(m.from ? { from: m.from, to: m.to, promotion: m.promotion } : m.san);
  const liveSans = black.msgs.filter((m) => m.type === "move").map((m) => m.move.san);
  const dbSans = storedMoves.map((m) => m.san);
  const historyMatches =
    dbGame.rowCount === 1 &&
    JSON.stringify(liveSans) === JSON.stringify(dbSans) &&
    over.result.reason === dbGame.rows[0].reason;
  record("Final authoritative board position, move history, and PostgreSQL record match 100%", "consistency", historyMatches, {
    plies: dbSans.length,
    sans: dbSans,
    finalFen: verifier.fen(),
    dbResult: dbGame.rows[0]?.result,
  });

  whiteA.close();
  whiteB.close();
  black.close();
  intruder.close();

  // 11. WebSocket message flood mitigation (RATE_PER_SEC = 12, RATE_STRIKES_TO_CLOSE = 20)
  const flooder = await connectClient(users[4]);
  for (let i = 0; i < 60; i++) {
    if (flooder.ws.readyState === WebSocket.OPEN) {
      flooder.send({ type: "ping", t: i });
    }
  }
  await sleep(500);
  record(
    "WebSocket message flooding rate-limited and terminated with close code 1008",
    "security",
    flooder.closeCode === 1008,
    { closeCode: flooder.closeCode, closeReason: flooder.closeReason, pongsReceivedOutOf60: flooder.msgs.filter((m) => m.type === "pong").length },
  );

  // 12. HTTP /api/auth/guest rate limit (> 20 per minute -> 429)
  const guestStatuses = [];
  for (let i = 0; i < 25; i++) {
    const r = await fetch(`${SERVER_HTTP}/api/auth/guest`, { method: "POST" });
    guestStatuses.push(r.status);
  }
  const hit429 = guestStatuses.includes(429);
  record("HTTP /api/auth/guest enforces 20/min per-IP rate limit (429)", "security", hit429, {
    okCount: guestStatuses.filter((s) => s === 200).length,
    rateLimited429Count: guestStatuses.filter((s) => s === 429).length,
  });

  // 13. Security Audit: POST /api/auth/ticket distributed per-user/per-IP rate-limiting (35 rapid requests)
  const ticketBurstStatuses = [];
  for (let i = 0; i < 35; i++) {
    const r = await getTicket(users[2].token);
    ticketBurstStatuses.push(r.status);
  }
  const ticketRateLimited = ticketBurstStatuses.includes(429);
  record("POST /api/auth/ticket enforces per-user & per-IP rate limiting (429)", "security", ticketRateLimited, {
    ok200Count: ticketBurstStatuses.filter((s) => s === 200).length,
    rateLimited429Count: ticketBurstStatuses.filter((s) => s === 429).length,
  });

  // 14. Security Audit: Per-user concurrent WebSocket cap enforcement (MAX_WS_PER_USER = 5)
  const multiSockets = [];
  let wsCapRejected = 0;
  for (let i = 0; i < 10; i++) {
    try {
      multiSockets.push(await connectClient(users[1]));
    } catch {
      wsCapRejected++;
    }
  }
  const openForSingleUser = multiSockets.filter((c) => c.ws.readyState === WebSocket.OPEN).length;
  for (const c of multiSockets) c.close();
  record("Per-user concurrent WebSocket cap enforced (MAX_WS_PER_USER=5)", "security", openForSingleUser <= 5 && wsCapRejected >= 5, {
    simultaneousOpenSocketsForOneUser: openForSingleUser,
    rejectedAttempts: wsCapRejected,
  });
} finally {
  await pool.query(`DELETE FROM games WHERE white_id = ANY($1::text[])`, [users.map((u) => u.id)]).catch(() => undefined);
  await pool.query(`DELETE FROM users WHERE id = ANY($1::text[]) OR username LIKE 'Guest_%'`, [users.map((u) => u.id)]).catch(() => undefined);
  await pool.end();
}

console.log(
  JSON.stringify(
    {
      testName: "consistency_and_security_audit",
      timestamp: new Date().toISOString(),
      environment: "local-staging-docker-redis7-postgres17",
      checks,
    },
    null,
    2,
  ),
);
