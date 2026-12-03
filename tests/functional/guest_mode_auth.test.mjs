import assert from "node:assert/strict";
import { after, test } from "node:test";

const TARGET_API = (process.env.TARGET_API ?? "https://chessandwhatever.codealisha99.workers.dev").replace(/\/$/, "");
const TARGET_WS = process.env.TARGET_WS ?? TARGET_API.replace(/^http/, "ws") + "/ws";
const PROD_ORIGIN = "https://gambit-mocha.vercel.app";

const activeSockets = new Set();

async function rawFetch(path, { method = "GET", token, origin = PROD_ORIGIN, body } = {}) {
  const headers = { Origin: origin };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;
  const res = await fetch(`${TARGET_API}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { res, json };
}

async function createGuest() {
  // Bodyless POST /api/auth/guest (CORS-simple request, no Content-Type or Authorization)
  const { res, json } = await rawFetch("/api/auth/guest", { method: "POST" });
  assert.equal(res.status, 200, `POST /api/auth/guest failed: ${res.status} ${JSON.stringify(json)}`);
  assert.equal(json?.ok, true);
  assert.equal(json.data.user.isGuest, true);
  assert.equal(res.headers.get("access-control-allow-origin"), PROD_ORIGIN);
  return { token: json.data.token, user: json.data.user };
}

async function getTicket(token) {
  const { res, json } = await rawFetch("/api/auth/ticket", { method: "POST", token });
  assert.equal(res.status, 200, `POST /api/auth/ticket failed: ${res.status} ${JSON.stringify(json)}`);
  assert.equal(json?.ok, true);
  return json.data.ticket;
}

class WsClient {
  constructor(name, session) {
    this.name = name;
    this.session = session;
    this.ws = null;
    this.queue = [];
    this.waiters = [];
  }

  async connect(explicitTicket) {
    const ticket = explicitTicket ?? (await getTicket(this.session.token));
    this.queue = [];
    this.waiters = [];
    const ws = new WebSocket(`${TARGET_WS}?ticket=${encodeURIComponent(ticket)}`);
    this.ws = ws;
    activeSockets.add(ws);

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
      ws.addEventListener("close", (e) => { clearTimeout(timer); reject(new Error(`${this.name}: WS closed (${e.code})`)); }, { once: true });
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
        reject(new Error(`${this.name}: timeout waiting for ${label} (buffered: ${this.queue.map((m) => m.type).join(",")})`));
      }, timeoutMs);
      const entry = { pred, resolve, reject, timer };
      this.waiters.push(entry);
    });
  }

  close() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      this.ws.close();
    }
    this.ws = null;
  }
}

after(() => {
  for (const ws of activeSockets) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
  }
});

test("1. Logged-out visitor initializes a single guest session, selects Bullet/Blitz/Rapid/Classical repeatedly, and preserves identity on refresh", async () => {
  const guest = await createGuest();
  const c = new WsClient("guest-visitor", guest);
  const hello = await c.connect();
  assert.equal(hello.user.id, guest.user.id);
  assert.equal(hello.user.isGuest, true);

  // Switch repeatedly across all four time-control categories using the SAME guest identity
  for (const tc of ["1+0", "3+2", "10+0", "30+0", "2+1", "5+0", "15+10", "3+0"]) {
    c.send({ type: "queue", tc });
    const lobby = await c.waitFor((m) => m.type === "lobby" && m.queuedFor === tc, 10_000, `queued ${tc}`);
    assert.equal(lobby.queuedFor, tc);
  }
  c.send({ type: "cancel_queue" });
  await c.waitFor((m) => m.type === "lobby" && m.queuedFor === null, 10_000, "cancel_queue");
  c.close();

  // Simulate page refresh: restore guest session via GET /api/me using stored token
  const me = await rawFetch("/api/me", { token: guest.token });
  assert.equal(me.res.status, 200);
  assert.equal(me.json?.ok, true);
  assert.equal(me.json.data.id, guest.user.id);
  assert.equal(me.json.data.username, guest.user.username);
  assert.equal(me.json.data.isGuest, true);

  // Re-establish WebSocket after refresh with the same guest identity
  const c2 = new WsClient("guest-after-refresh", guest);
  const hello2 = await c2.connect();
  assert.equal(hello2.user.id, guest.user.id);
  c2.close();
});

test("2. Two logged-out guest visitors matchmake, play moves, and incompatible time controls never cross-match", async () => {
  const g1 = await createGuest();
  const g2 = await createGuest();
  const c1 = new WsClient("guest-1", g1);
  const c2 = new WsClient("guest-2", g2);
  await Promise.all([c1.connect(), c2.connect()]);

  // Incompatible time controls: g1 in Bullet 1+0, g2 in Classical 30+0 -> must NOT match
  c1.send({ type: "queue", tc: "1+0" });
  c2.send({ type: "queue", tc: "30+0" });
  const [l1, l2] = await Promise.all([
    c1.waitFor((m) => m.type === "lobby" && m.queuedFor === "1+0", 10_000, "g1 waiting 1+0"),
    c2.waitFor((m) => m.type === "lobby" && m.queuedFor === "30+0", 10_000, "g2 waiting 30+0"),
  ]);
  assert.equal(l1.queuedFor, "1+0");
  assert.equal(l2.queuedFor, "30+0");

  // Now g2 switches to Bullet 1+0 -> must pair cleanly in 1+0
  c2.send({ type: "queue", tc: "1+0" });
  const [gs1, gs2] = await Promise.all([
    c1.waitFor((m) => m.type === "game_state", 10_000, "g1 matched 1+0"),
    c2.waitFor((m) => m.type === "game_state", 10_000, "g2 matched 1+0"),
  ]);
  const gameId = gs1.game.id;
  assert.equal(gameId, gs2.game.id);
  assert.equal(gs1.game.tc, "1+0");

  const white = gs1.game.you === "white" ? c1 : c2;
  const black = gs1.game.you === "white" ? c2 : c1;
  white.send({ type: "move", gameId, move: { from: "e2", to: "e4" } });
  await Promise.all([
    white.waitFor((m) => m.type === "move" && m.ply === 1),
    black.waitFor((m) => m.type === "move" && m.ply === 1),
  ]);
  black.send({ type: "move", gameId, move: { from: "e7", to: "e5" } });
  await Promise.all([
    white.waitFor((m) => m.type === "move" && m.ply === 2),
    black.waitFor((m) => m.type === "move" && m.ply === 2),
  ]);

  white.send({ type: "resign", gameId });
  await Promise.all([
    white.waitFor((m) => m.type === "game_over"),
    black.waitFor((m) => m.type === "game_over"),
  ]);
  c1.close();
  c2.close();
});

test("3. Authenticated registered user selects Bullet, Blitz, Rapid, and Classical modes cleanly", async () => {
  const uname = `audit_${Date.now().toString(36).slice(-7)}`;
  const signup = await rawFetch("/api/auth/signup", {
    method: "POST",
    body: { username: uname, password: "AuditPassword123!" },
  });
  assert.equal(signup.res.status, 200, `Signup failed: ${signup.res.status} ${JSON.stringify(signup.json)}`);
  assert.equal(signup.json.data.user.isGuest, false);

  const authClient = new WsClient("registered-user", signup.json.data);
  const hello = await authClient.connect();
  assert.equal(hello.user.username, uname);

  for (const tc of ["1+0", "3+2", "10+0", "30+0"]) {
    authClient.send({ type: "queue", tc });
    const lobby = await authClient.waitFor((m) => m.type === "lobby" && m.queuedFor === tc, 10_000, `auth queued ${tc}`);
    assert.equal(lobby.queuedFor, tc);
  }
  authClient.send({ type: "cancel_queue" });
  await authClient.waitFor((m) => m.type === "lobby" && m.queuedFor === null, 10_000, "auth cancel_queue");
  authClient.close();
});

test("4. Security: invalid guest tokens, revoked/expired sessions, and unauthorized API requests are rejected with 401", async () => {
  // Unauthorized API requests (no Authorization header)
  for (const [method, path] of [
    ["GET", "/api/me"],
    ["POST", "/api/auth/ticket"],
    ["POST", "/api/auth/logout"],
    ["PATCH", "/api/me"],
  ]) {
    const { res } = await rawFetch(path, { method });
    assert.equal(res.status, 401, `${method} ${path} without token must return 401`);
  }

  // Invalid/forged guest token rejected on HTTP & WebSocket
  const forged = "eyJzdWIiOiJhdHRhY2tlciIsImV4cCI6OTk5OTk5OTk5OTk5OX0.invalidsignature";
  const badMe = await rawFetch("/api/me", { token: forged });
  assert.equal(badMe.res.status, 401, "Forged token must be rejected on /api/me");
  const badTicket = await rawFetch("/api/auth/ticket", { method: "POST", token: forged });
  assert.equal(badTicket.res.status, 401, "Forged token must be rejected on /api/auth/ticket");

  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${TARGET_WS}?token=${encodeURIComponent(forged)}`);
        activeSockets.add(ws);
        ws.addEventListener("open", () => { ws.close(); resolve(); }, { once: true });
        ws.addEventListener("error", () => reject(new Error("rejected")), { once: true });
        ws.addEventListener("close", () => reject(new Error("closed")), { once: true });
      }),
    "Forged token WS upgrade must be rejected",
  );

  // Revoked (expired) guest session handled gracefully
  const guest = await createGuest();
  const logout = await rawFetch("/api/auth/logout", { method: "POST", token: guest.token });
  assert.equal(logout.res.status, 200);

  const afterRevokeMe = await rawFetch("/api/me", { token: guest.token });
  assert.equal(afterRevokeMe.res.status, 401, "Revoked guest session must return 401 on /api/me");
  const afterRevokeTicket = await rawFetch("/api/auth/ticket", { method: "POST", token: guest.token });
  assert.equal(afterRevokeTicket.res.status, 401, "Revoked guest session must return 401 on /api/auth/ticket");

  // Visitor can cleanly recover with a fresh guest session after expiration/revocation
  const recovered = await createGuest();
  assert.notEqual(recovered.user.id, guest.user.id);
});
