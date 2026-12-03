import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const TARGET_API = (process.env.TARGET_API ?? "https://chessandwhatever.codealisha99.workers.dev").replace(/\/$/, "");
const TARGET_WS = process.env.TARGET_WS ?? TARGET_API.replace(/^http/, "ws") + "/ws";
const PROD_ORIGIN = "https://gambit-mocha.vercel.app";
const PREVIEW_ORIGIN = "https://gambit-git-main-codealisha99s-projects.vercel.app";
const EVIL_ORIGIN = "https://evil.example.com";

const AUDIT_TIME_CONTROLS = [
  { category: "Bullet", tc: "1+0", initialMs: 60_000, incrementMs: 0 },
  { category: "Bullet", tc: "2+1", initialMs: 120_000, incrementMs: 1_000 },
  { category: "Blitz", tc: "3+0", initialMs: 180_000, incrementMs: 0 },
  { category: "Blitz", tc: "3+2", initialMs: 180_000, incrementMs: 2_000 },
  { category: "Blitz", tc: "5+0", initialMs: 300_000, incrementMs: 0 },
  { category: "Rapid", tc: "10+0", initialMs: 600_000, incrementMs: 0 },
  { category: "Rapid", tc: "15+10", initialMs: 900_000, incrementMs: 10_000 },
  { category: "Classical", tc: "30+0", initialMs: 1_800_000, incrementMs: 0 },
];

async function apiJson(path, { method = "GET", token, origin = PROD_ORIGIN, body } = {}) {
  const start = performance.now();
  const res = await fetch(`${TARGET_API}${path}`, {
    method,
    headers: {
      Origin: origin,
      ...(body ? { "Content-Type": "application/json" } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const ms = Math.round(performance.now() - start);
  const json = await res.json().catch(() => null);
  return { res, json, ms };
}

async function createGuest() {
  const { res, json } = await apiJson("/api/auth/guest", { method: "POST" });
  assert.equal(res.status, 200, `POST /api/auth/guest failed: ${res.status} ${JSON.stringify(json)}`);
  assert.equal(json?.ok, true);
  return { token: json.data.token, user: json.data.user };
}

async function getTicket(token) {
  const { res, json } = await apiJson("/api/auth/ticket", { method: "POST", token });
  assert.equal(res.status, 200, `POST /api/auth/ticket failed: ${res.status} ${JSON.stringify(json)}`);
  assert.equal(json?.ok, true);
  return json.data.ticket;
}

class WsClient {
  constructor(name, guest) {
    this.name = name;
    this.guest = guest;
    this.ws = null;
    this.queue = [];
    this.waiters = [];
  }

  async connect(explicitTicket) {
    const ticket = explicitTicket ?? (await getTicket(this.guest.token));
    this.queue = [];
    this.waiters = [];
    const ws = new WebSocket(`${TARGET_WS}?ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;

    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      const idx = this.waiters.findIndex((w) => w.pred(msg));
      if (idx >= 0) {
        const [w] = this.waiters.splice(idx, 1);
        clearTimeout(w.timer);
        w.resolve(msg);
      } else {
        this.queue.push(msg);
      }
    });

    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`${this.name}: WS open timeout`)), 15_000);
      ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error(`${this.name}: WS connect error`)); }, { once: true });
      ws.addEventListener("close", (e) => { clearTimeout(timer); reject(new Error(`${this.name}: WS closed before open (${e.code})`)); }, { once: true });
    });

    return this.waitFor((m) => m.type === "hello", 10_000, "hello");
  }

  send(msg) {
    assert.ok(this.ws && this.ws.readyState === WebSocket.OPEN, `${this.name}: WS not open`);
    this.ws.send(JSON.stringify(msg));
  }

  waitFor(pred, timeoutMs = 10_000, label = "message") {
    const idx = this.queue.findIndex(pred);
    if (idx >= 0) {
      const [msg] = this.queue.splice(idx, 1);
      return Promise.resolve(msg);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const i = this.waiters.indexOf(entry);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new Error(`${this.name}: timed out waiting for ${label} (buffered: ${this.queue.map((m) => m.type).join(",")})`));
      }, timeoutMs);
      const entry = { pred, resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  clearQueue() {
    this.queue = [];
  }

  close() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.close();
    }
    this.ws = null;
  }
}

const guests = [];
const activeClients = new Set();

function track(client) {
  activeClients.add(client);
  return client;
}

before(async () => {
  // Provision 6 reusable guest accounts (stays well within 20/min IP auth limit)
  for (let i = 0; i < 6; i++) {
    guests.push(await createGuest());
  }
});

after(() => {
  for (const c of activeClients) c.close();
});

test("1. Worker and game server health + stats endpoints respond with valid container telemetry", async () => {
  const h1 = await apiJson("/health");
  assert.equal(h1.res.status, 200);
  assert.equal(h1.json?.ok, true);
  assert.equal(h1.json?.data?.status, "ok");
  assert.equal(typeof h1.json?.data?.instance, "string");

  const h2 = await apiJson("/api/health");
  assert.equal(h2.res.status, 200);
  assert.equal(h2.json?.ok, true);
  assert.equal(h2.json?.data?.instance, h1.json?.data?.instance);

  const stats = await apiJson("/api/stats");
  assert.equal(stats.res.status, 200);
  assert.equal(stats.json?.ok, true);
  assert.equal(typeof stats.json?.data?.online, "number");
  assert.equal(typeof stats.json?.data?.playing, "number");
  assert.equal(typeof stats.json?.data?.waiting, "number");
  console.log(`  [telemetry] instance=${h1.json.data.instance} /health=${h1.ms}ms /api/health=${h2.ms}ms /api/stats=${stats.ms}ms`);
});

test("2. CORS allows production and Vercel preview origins and rejects untrusted origins", async () => {
  for (const origin of [PROD_ORIGIN, PREVIEW_ORIGIN]) {
    const pre = await fetch(`${TARGET_API}/api/auth/guest`, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST" },
    });
    assert.equal(pre.status, 204, `Preflight failed for ${origin}`);
    assert.equal(pre.headers.get("access-control-allow-origin"), origin);

    const getRes = await apiJson("/api/health", { origin });
    assert.equal(getRes.res.status, 200);
    assert.equal(getRes.res.headers.get("access-control-allow-origin"), origin);
  }

  const badPre = await fetch(`${TARGET_API}/api/auth/guest`, {
    method: "OPTIONS",
    headers: { Origin: EVIL_ORIGIN, "Access-Control-Request-Method": "POST" },
  });
  assert.equal(badPre.status, 403, "Disallowed origin preflight must be rejected with 403");
  assert.equal(badPre.headers.get("access-control-allow-origin"), null);

  const badGet = await apiJson("/api/health", { origin: EVIL_ORIGIN });
  assert.equal(badGet.res.headers.get("access-control-allow-origin"), null);
});

test("3. WebSocket single-use ticket handshake succeeds once and rejects replay", async () => {
  const ticket = await getTicket(guests[0].token);
  const c1 = track(new WsClient("ticket-primary", guests[0]));
  const hello = await c1.connect(ticket);
  assert.equal(hello.type, "hello");
  assert.equal(hello.user.id, guests[0].user.id);
  c1.close();

  // Replaying the same single-use ticket must be rejected
  const replay = track(new WsClient("ticket-replay", guests[0]));
  await assert.rejects(() => replay.connect(ticket));
});

test("4. Authenticated private room game creation and joining works end-to-end", async () => {
  const host = track(new WsClient("room-host", guests[0]));
  const joiner = track(new WsClient("room-joiner", guests[1]));
  await Promise.all([host.connect(), joiner.connect()]);

  host.send({ type: "create_room", tc: "3+2", color: "white" });
  const lobby = await host.waitFor((m) => m.type === "lobby" && m.room?.code, 10_000, "room created");
  const code = lobby.room.code;
  assert.equal(lobby.room.tc, "3+2");

  joiner.send({ type: "join_room", code });
  const [gsHost, gsJoiner] = await Promise.all([
    host.waitFor((m) => m.type === "game_state", 10_000, "host game_state"),
    joiner.waitFor((m) => m.type === "game_state", 10_000, "joiner game_state"),
  ]);
  const gameId = gsHost.game.id;
  assert.equal(gameId, gsJoiner.game.id);
  assert.equal(gsHost.game.tc, "3+2");
  assert.equal(gsHost.game.you, "white");
  assert.equal(gsJoiner.game.you, "black");

  // Clean abort before first moves
  host.send({ type: "abort", gameId });
  await Promise.all([
    host.waitFor((m) => m.type === "game_over", 10_000, "host game_over"),
    joiner.waitFor((m) => m.type === "game_over", 10_000, "joiner game_over"),
  ]);
  host.close();
  joiner.close();
});

test("5. All Bullet, Blitz, Rapid, and Classical time controls matchmake, sync moves, enforce clocks/increments, and reject illegal moves", async () => {
  const p1 = track(new WsClient("tc-p1", guests[0]));
  const p2 = track(new WsClient("tc-p2", guests[1]));
  await Promise.all([p1.connect(), p2.connect()]);

  for (const spec of AUDIT_TIME_CONTROLS) {
    p1.clearQueue();
    p2.clearQueue();

    p1.send({ type: "queue", tc: spec.tc });
    p2.send({ type: "queue", tc: spec.tc });

    const [gs1, gs2] = await Promise.all([
      p1.waitFor((m) => m.type === "game_state", 10_000, `${spec.tc} p1 game_state`),
      p2.waitFor((m) => m.type === "game_state", 10_000, `${spec.tc} p2 game_state`),
    ]);

    const gameId = gs1.game.id;
    assert.equal(gameId, gs2.game.id, `${spec.tc} mismatched game IDs`);
    assert.equal(gs1.game.tc, spec.tc, `${spec.tc} tc mismatch`);
    assert.equal(gs1.game.clocks.white, spec.initialMs, `${spec.tc} initial white clock mismatch`);
    assert.equal(gs1.game.clocks.black, spec.initialMs, `${spec.tc} initial black clock mismatch`);
    assert.ok(gs1.game.clocks.firstMoveMs > 0 && gs1.game.clocks.firstMoveMs <= 30_000, `${spec.tc} firstMoveMs out of range`);

    const white = gs1.game.you === "white" ? p1 : p2;
    const black = gs1.game.you === "white" ? p2 : p1;
    assert.notEqual(white, black);

    // Ply 1: White plays e2->e4
    white.send({ type: "move", gameId, move: { from: "e2", to: "e4" } });
    const [m1w, m1b] = await Promise.all([
      white.waitFor((m) => m.type === "move" && m.ply === 1, 10_000, `${spec.tc} ply 1 white`),
      black.waitFor((m) => m.type === "move" && m.ply === 1, 10_000, `${spec.tc} ply 1 black`),
    ]);
    assert.equal(m1w.move.san, "e4");
    assert.equal(m1b.move.san, "e4");

    // Ply 2: Black plays e7->e5
    black.send({ type: "move", gameId, move: { from: "e7", to: "e5" } });
    const [m2w, m2b] = await Promise.all([
      white.waitFor((m) => m.type === "move" && m.ply === 2, 10_000, `${spec.tc} ply 2 white`),
      black.waitFor((m) => m.type === "move" && m.ply === 2, 10_000, `${spec.tc} ply 2 black`),
    ]);
    assert.equal(m2w.move.san, "e5");
    assert.equal(m2b.move.san, "e5");
    assert.equal(m2w.clocks.ticking, "white", `${spec.tc} clock must start ticking after ply 2`);

    // On 3+0, verify illegal move rejection
    if (spec.tc === "3+0") {
      white.send({ type: "move", gameId, move: { from: "g1", to: "g5" } });
      const rej = await white.waitFor((m) => m.type === "move_rejected", 10_000, "move_rejected");
      assert.match(rej.reason, /illegal/i);
    }

    // On 2+1 and 3+2, wait ~600ms and verify increment is applied on White's 2nd move
    if (spec.tc === "2+1" || spec.tc === "3+2") {
      await new Promise((r) => setTimeout(r, 600));
      white.send({ type: "move", gameId, move: { from: "g1", to: "f3" } });
      const [m3w, m3b] = await Promise.all([
        white.waitFor((m) => m.type === "move" && m.ply === 3, 10_000, `${spec.tc} ply 3 white`),
        black.waitFor((m) => m.type === "move" && m.ply === 3, 10_000, `${spec.tc} ply 3 black`),
      ]);
      assert.equal(m3w.move.san, "Nf3");
      assert.equal(m3b.move.san, "Nf3");
      // With 600ms think time and >=1000ms increment, White's clock must reflect the increment
      assert.ok(
        m3w.clocks.white >= spec.initialMs - 200,
        `${spec.tc} increment not applied: white=${m3w.clocks.white}, initial=${spec.initialMs}`,
      );
      assert.equal(m3w.clocks.ticking, "black");
    }

    // Cleanly finish game via resign so players can reuse sockets for the next TC
    white.send({ type: "resign", gameId });
    const [over1, over2] = await Promise.all([
      white.waitFor((m) => m.type === "game_over", 10_000, `${spec.tc} white game_over`),
      black.waitFor((m) => m.type === "game_over", 10_000, `${spec.tc} black game_over`),
    ]);
    assert.equal(over1.result.reason, "resignation");
    assert.equal(over2.result.winner, "black");
    console.log(`  [PASS] ${spec.category.padEnd(9)} ${spec.tc.padEnd(5)} gameId=${gameId}`);
  }

  p1.close();
  p2.close();
});

test("6. Matchmaking queue cancel removes player cleanly so they do not match", async () => {
  const p1 = track(new WsClient("cancel-p1", guests[0]));
  const p2 = track(new WsClient("cancel-p2", guests[1]));
  await Promise.all([p1.connect(), p2.connect()]);

  p1.send({ type: "queue", tc: "5+0" });
  const q1 = await p1.waitFor((m) => m.type === "lobby" && m.queuedFor === "5+0", 10_000, "p1 queued");
  assert.equal(q1.queuedFor, "5+0");

  p1.send({ type: "cancel_queue" });
  const c1 = await p1.waitFor((m) => m.type === "lobby" && m.queuedFor === null, 10_000, "p1 canceled");
  assert.equal(c1.queuedFor, null);

  // p2 joins 5+0; must wait in lobby (not match p1)
  p2.send({ type: "queue", tc: "5+0" });
  const q2 = await p2.waitFor((m) => m.type === "lobby" && m.queuedFor === "5+0", 10_000, "p2 queued alone");
  assert.equal(q2.queuedFor, "5+0");

  p2.send({ type: "cancel_queue" });
  await p2.waitFor((m) => m.type === "lobby" && m.queuedFor === null, 10_000, "p2 canceled");
  p1.close();
  p2.close();
});

test("7. Cross-time-control isolation and queue switching never creates ghost queue matches", async () => {
  const pA = track(new WsClient("switch-A", guests[0]));
  const pB = track(new WsClient("switch-B", guests[1]));
  const pC = track(new WsClient("switch-C", guests[2]));
  await Promise.all([pA.connect(), pB.connect(), pC.connect()]);

  // Player A queues Bullet 1+0, then switches directly to Blitz 3+2 without explicit cancel
  pA.send({ type: "queue", tc: "1+0" });
  await pA.waitFor((m) => m.type === "lobby" && m.queuedFor === "1+0", 10_000, "pA queued 1+0");

  pA.send({ type: "queue", tc: "3+2" });
  await pA.waitFor((m) => m.type === "lobby" && m.queuedFor === "3+2", 10_000, "pA switched to 3+2");

  // Player B queues Bullet 1+0 -> must NOT match Player A!
  pB.send({ type: "queue", tc: "1+0" });
  const bLobby = await pB.waitFor((m) => m.type === "lobby" && m.queuedFor === "1+0", 10_000, "pB waits in 1+0");
  assert.equal(bLobby.queuedFor, "1+0");

  // Player C queues Blitz 3+2 -> MUST match Player A in 3+2!
  pC.send({ type: "queue", tc: "3+2" });
  const [gsA, gsC] = await Promise.all([
    pA.waitFor((m) => m.type === "game_state", 10_000, "pA matched 3+2"),
    pC.waitFor((m) => m.type === "game_state", 10_000, "pC matched 3+2"),
  ]);
  const gameId = gsA.game.id;
  assert.equal(gameId, gsC.game.id);
  assert.equal(gsA.game.tc, "3+2");

  // Cleanup
  pB.send({ type: "cancel_queue" });
  await pB.waitFor((m) => m.type === "lobby" && m.queuedFor === null, 10_000, "pB canceled");
  pA.send({ type: "abort", gameId });
  await Promise.all([
    pA.waitFor((m) => m.type === "game_over", 10_000),
    pC.waitFor((m) => m.type === "game_over", 10_000),
  ]);
  pA.close();
  pB.close();
  pC.close();
});

test("8. Disconnect, opponent presence notification, and reconnect resynchronize live game state", async () => {
  const p1 = track(new WsClient("reconn-p1", guests[0]));
  const p2 = track(new WsClient("reconn-p2", guests[1]));
  await Promise.all([p1.connect(), p2.connect()]);

  p1.send({ type: "queue", tc: "10+0" });
  p2.send({ type: "queue", tc: "10+0" });
  const [gs1, gs2] = await Promise.all([
    p1.waitFor((m) => m.type === "game_state", 10_000),
    p2.waitFor((m) => m.type === "game_state", 10_000),
  ]);
  const gameId = gs1.game.id;
  const white = gs1.game.you === "white" ? p1 : p2;
  const black = gs1.game.you === "white" ? p2 : p1;

  // Play 2 plies so game is actively running
  white.send({ type: "move", gameId, move: { from: "d2", to: "d4" } });
  await Promise.all([
    white.waitFor((m) => m.type === "move" && m.ply === 1),
    black.waitFor((m) => m.type === "move" && m.ply === 1),
  ]);
  black.send({ type: "move", gameId, move: { from: "d7", to: "d5" } });
  await Promise.all([
    white.waitFor((m) => m.type === "move" && m.ply === 2),
    black.waitFor((m) => m.type === "move" && m.ply === 2),
  ]);

  // White disconnects abruptly
  white.close();
  const dropped = await black.waitFor(
    (m) => m.type === "presence" && m.color === "white" && m.connected === false,
    10_000,
    "opponent disconnect presence",
  );
  assert.equal(dropped.gameId, gameId);
  assert.equal(dropped.color, "white");
  assert.equal(dropped.connected, false);
  assert.ok(dropped.abandonMs > 0, "abandonMs countdown must start on disconnect");

  // White reconnects with a fresh ticket and must automatically receive full game_state resync
  const whiteReborn = track(new WsClient("reconn-white-reborn", white.guest));
  const restoredPromise = black.waitFor(
    (m) => m.type === "presence" && m.color === "white" && m.connected === true,
    10_000,
    "opponent reconnect presence",
  );
  await whiteReborn.connect();
  const [resync, restored] = await Promise.all([
    whiteReborn.waitFor((m) => m.type === "game_state", 10_000, "reconnect game_state resync"),
    restoredPromise,
  ]);
  assert.equal(resync.game.id, gameId);
  assert.equal(resync.game.moves.length, 2);
  assert.equal(resync.game.moves[0].san, "d4");
  assert.equal(resync.game.moves[1].san, "d5");
  assert.equal(restored.connected, true);
  assert.equal(restored.abandonMs, null);

  // Clean finish
  whiteReborn.send({ type: "resign", gameId });
  await Promise.all([
    whiteReborn.waitFor((m) => m.type === "game_over", 10_000),
    black.waitFor((m) => m.type === "game_over", 10_000),
  ]);
  whiteReborn.close();
  black.close();
});

test("9. Concurrent matchmaking pairs 6 simultaneous players into 3 disjoint games with zero duplicates", async () => {
  const clients = guests.map((g, i) => track(new WsClient(`conc-${i}`, g)));
  await Promise.all(clients.map((c) => c.connect()));

  // Blast all 6 queue requests concurrently
  for (const c of clients) c.send({ type: "queue", tc: "5+0" });

  const states = await Promise.all(clients.map((c) => c.waitFor((m) => m.type === "game_state", 15_000, `${c.name} game_state`)));
  const byGame = new Map();
  for (let i = 0; i < states.length; i++) {
    const g = states[i].game;
    assert.equal(g.tc, "5+0");
    assert.notEqual(g.white.id, g.black.id, "Player must never match themselves");
    const list = byGame.get(g.id) ?? [];
    list.push({ client: clients[i], you: g.you, userId: clients[i].guest.user.id });
    byGame.set(g.id, list);
  }

  assert.equal(byGame.size, 3, `Expected 3 distinct games for 6 concurrent players, got ${byGame.size}`);
  for (const [gid, pair] of byGame) {
    assert.equal(pair.length, 2, `Game ${gid} should have exactly 2 players`);
    const colors = new Set(pair.map((p) => p.you));
    assert.deepEqual([...colors].sort(), ["black", "white"]);
    pair[0].client.send({ type: "abort", gameId: gid });
    await Promise.all(pair.map((p) => p.client.waitFor((m) => m.type === "game_over", 10_000)));
  }

  for (const c of clients) c.close();
  console.log(`  [PASS] Concurrent matchmaking created 3 disjoint games: ${[...byGame.keys()].join(", ")}`);
});
