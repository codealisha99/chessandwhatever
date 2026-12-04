import { summarize } from "./lib/stats.mjs";

const PROD_API = "https://chessandwhatever.codealisha99.workers.dev";
const PROD_WS = "wss://chessandwhatever.codealisha99.workers.dev/ws";
const PROD_ORIGIN = "https://gambit-mocha.vercel.app";

const MOVES = [
  { from: "e2", to: "e4" }, { from: "e7", to: "e5" },
  { from: "g1", to: "f3" }, { from: "b8", to: "c6" },
  { from: "f1", to: "b5" }, { from: "a7", to: "a6" },
  { from: "b5", to: "a4" }, { from: "g8", to: "f6" },
  { from: "e1", to: "g1" }, { from: "f8", to: "e7" },
  { from: "f1", to: "e1" }, { from: "b7", to: "b5" },
  { from: "a4", to: "b3" }, { from: "d7", to: "d6" },
  { from: "c2", to: "c3" }, { from: "e8", to: "g8" },
];

async function timedFetch(path, opts = {}) {
  const t0 = performance.now();
  const res = await fetch(`${PROD_API}${path}`, {
    ...opts,
    headers: { Origin: PROD_ORIGIN, ...(opts.headers || {}) },
  });
  const ms = performance.now() - t0;
  const json = await res.json().catch(() => null);
  return { status: res.status, ms, json, headers: res.headers };
}

async function openProdWs(token) {
  const t0 = performance.now();
  const tRes = await timedFetch("/api/auth/ticket", { method: "POST", headers: { Authorization: `Bearer ${token}` } });
  if (tRes.status !== 200) throw new Error(`ticket HTTP ${tRes.status}`);
  const ticket = tRes.json.data.ticket;
  const w0 = performance.now();
  const ws = new WebSocket(`${PROD_WS}?ticket=${encodeURIComponent(ticket)}`);
  const queue = [];
  const waiters = [];
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const recvAt = performance.now();
    const idx = waiters.findIndex((w) => w.pred(msg));
    if (idx >= 0) {
      const [w] = waiters.splice(idx, 1);
      clearTimeout(w.timer);
      w.resolve({ msg, recvAt });
    } else {
      queue.push({ msg, recvAt });
    }
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("prod ws open timeout")), 15_000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("prod ws error")); }, { once: true });
  });
  const wsConnectMs = performance.now() - w0;
  const waitFor = (pred, timeoutMs = 10_000) => {
    const idx = queue.findIndex((x) => pred(x.msg));
    if (idx >= 0) return Promise.resolve(queue.splice(idx, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("prod waitFor timeout")), timeoutMs);
      waiters.push({ pred, resolve, reject, timer });
    });
  };
  await waitFor((m) => m.type === "hello");
  return { ws, ticketMs: tRes.ms, wsConnectMs, totalMs: performance.now() - t0, send: (m) => ws.send(JSON.stringify(m)), waitFor };
}

// Safe, low-volume production observations (20 HTTP samples + 2 guest accounts + 1 game x 16 plies)
const healthMs = [];
const statsMs = [];
let instanceId = null;

for (let i = 0; i < 20; i++) {
  const h = await timedFetch("/api/health");
  if (h.status === 200) {
    healthMs.push(h.ms);
    instanceId = h.json?.data?.instance ?? instanceId;
  }
  const s = await timedFetch("/api/stats");
  if (s.status === 200) statsMs.push(s.ms);
}

const g1 = await timedFetch("/api/auth/guest", { method: "POST" });
const g2 = await timedFetch("/api/auth/guest", { method: "POST" });
const token1 = g1.json.data.token;
const token2 = g2.json.data.token;

const ticketMs = [];
const wsConnectMs = [];
for (let i = 0; i < 8; i++) {
  const c = await openProdWs(token1);
  ticketMs.push(c.ticketMs);
  wsConnectMs.push(c.wsConnectMs);
  c.ws.close();
}

const c1 = await openProdWs(token1);
const c2 = await openProdWs(token2);

// 25 ping -> pong RTT samples over real WAN to Cloudflare edge + container
const pingRttMs = [];
for (let i = 0; i < 25; i++) {
  const t0 = performance.now();
  c1.send({ type: "ping", t: t0 });
  const { recvAt } = await c1.waitFor((m) => m.type === "pong");
  pingRttMs.push(recvAt - t0);
}

// 1 live private room game x 16 plies
const g0 = performance.now();
c1.send({ type: "create_room", tc: "5+0", color: "white" });
const lobby = await c1.waitFor((m) => m.type === "lobby" && Boolean(m.room?.code));
const code = lobby.msg.room.code;
c2.send({ type: "join_room", code });
const [gs1, gs2] = await Promise.all([
  c1.waitFor((m) => m.type === "game_state"),
  c2.waitFor((m) => m.type === "game_state"),
]);
const gameInitMs = Math.max(gs1.recvAt, gs2.recvAt) - g0;
const gameId = gs1.msg.game.id;

const moveAckMs = [];
const moveOppDeliveryMs = [];
for (let ply = 0; ply < MOVES.length; ply++) {
  const mover = ply % 2 === 0 ? c1 : c2;
  const opp = ply % 2 === 0 ? c2 : c1;
  const sendAt = performance.now();
  mover.send({ type: "move", gameId, move: MOVES[ply] });
  const [ack, deliv] = await Promise.all([
    mover.waitFor((m) => m.type === "move" && m.ply === ply + 1),
    opp.waitFor((m) => m.type === "move" && m.ply === ply + 1),
  ]);
  moveAckMs.push(ack.recvAt - sendAt);
  moveOppDeliveryMs.push(deliv.recvAt - sendAt);
}

c1.send({ type: "resign", gameId });
await Promise.all([c1.waitFor((m) => m.type === "game_over"), c2.waitFor((m) => m.type === "game_over")]);
c1.ws.close();
c2.ws.close();

// Safe negative security spot checks on live production
const unauthMe = await timedFetch("/api/me");
const unauthTicket = await timedFetch("/api/auth/ticket", { method: "POST" });
const badOriginPre = await fetch(`${PROD_API}/api/health`, {
  method: "OPTIONS",
  headers: { Origin: "https://evil.example.com", "Access-Control-Request-Method": "GET" },
});

console.log(
  JSON.stringify(
    {
      testName: "live_production_safe_probe",
      timestamp: new Date().toISOString(),
      environment: "production-cloudflare-worker-container-neon",
      target: PROD_API,
      containerInstanceId: instanceId,
      http: {
        healthMs: summarize(healthMs),
        statsMs: summarize(statsMs),
        guestCreateMs: summarize([g1.ms, g2.ms]),
        ticketIssuanceMs: summarize(ticketMs),
      },
      websocket: {
        connectMs: summarize(wsConnectMs),
        pingPongRttMs: summarize(pingRttMs),
        gameInitMs: Number(gameInitMs.toFixed(2)),
        moveSenderAckMs: summarize(moveAckMs),
        moveOpponentDeliveryMs: summarize(moveOppDeliveryMs),
      },
      securitySpotCheck: {
        unauthMeStatus: unauthMe.status,
        unauthTicketStatus: unauthTicket.status,
        disallowedOriginPreflightStatus: badOriginPre.status,
      },
    },
    null,
    2,
  ),
);
