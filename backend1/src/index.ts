import { createServer, type IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import { verifyToken } from "./auth.ts";
import { startGuestCleanupScheduler } from "./cleanup.ts";
import { config } from "./config.ts";
import { migrate, repo, type User } from "./db.ts";
import { GameManager } from "./GameManager.ts";
import { createHttpHandler } from "./http.ts";
import { log } from "./logger.ts";
import { metrics } from "./metrics.ts";
import { closeRedis, K, rateLimited, redis, revocation, waitForRedis } from "./redis.ts";

const HEARTBEAT_MS = 25_000;

const manager = new GameManager();
const server = createServer(createHttpHandler(manager));
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });

function clientIp(req: IncomingMessage): string {
  const fwd = req.headers["x-forwarded-for"];
  const first = (Array.isArray(fwd) ? fwd[0] : fwd)?.split(",")[0]?.trim();
  return (config.trustProxy && first) || req.socket.remoteAddress || "unknown";
}

function rejectUpgrade(socket: { write: (s: string) => void; destroy: () => void }, status: number, text: string): void {
  socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\n\r\n`);
  socket.destroy();
}

// Authenticate and enforce connection limits before accepting the upgrade so anonymous or abusive sockets never reach the game layer.
server.on("upgrade", async (req, socket, head) => {
  const upgradeStart = performance.now();
  const url = new URL(req.url ?? "/", "http://localhost");
  if (url.pathname !== "/ws") {
    return rejectUpgrade(socket, 404, "Not Found");
  }

  const ip = clientIp(req);
  if (await rateLimited("ws-ip", ip, config.wsUpgradeRateMaxPerIp, config.wsUpgradeRateWindowMs)) {
    return rejectUpgrade(socket, 429, "Too Many Requests");
  }

  let authContext: { userId: string; sessionId?: string; user?: User; issuedAt?: number } | null = null;
  const ticket = url.searchParams.get("ticket");
  if (ticket) {
    const raw = await redis.getdel(K.ticket(ticket)).catch(() => null);
    if (raw) {
      try {
        authContext = JSON.parse(raw);
      } catch {
        authContext = null;
      }
    } else {
      metrics.inc("ticket_replay_attempts_total");
    }
  } else {
    // Backward-compatibility token fallback
    const token = url.searchParams.get("token");
    if (token) {
      authContext = verifyToken(token);
    }
  }

  if (!authContext || !authContext.userId) {
    metrics.inc("auth_failures_total");
    return rejectUpgrade(socket, 401, "Unauthorized");
  }

  let user: User | null = authContext.user ?? null;

  if (ticket && user) {
    // Zero-DB fast path: ticket was issued after DB auth within the last 30s; verify instant Redis revocation!
    if (await revocation.isRevoked(authContext.sessionId, authContext.userId, authContext.issuedAt)) {
      metrics.inc("auth_failures_total");
      return rejectUpgrade(socket, 401, "Unauthorized");
    }
  } else {
    // Legacy token or ticket without embedded user: verify session & user against PostgreSQL
    if (authContext.sessionId) {
      const revoked = await revocation.isRevoked(authContext.sessionId, authContext.userId);
      if (revoked) {
        metrics.inc("auth_failures_total");
        return rejectUpgrade(socket, 401, "Unauthorized");
      }
      const row = await repo.findUserWithSession(authContext.userId, authContext.sessionId).catch(() => null);
      if (!row || row.session.revokedAt !== null || row.session.expiresAt <= Date.now()) {
        metrics.inc("auth_failures_total");
        return rejectUpgrade(socket, 401, "Unauthorized");
      }
      user = row.user;
    } else {
      user = await repo.findUserById(authContext.userId).catch(() => null);
      if (!user) {
        metrics.inc("auth_failures_total");
        return rejectUpgrade(socket, 401, "Unauthorized");
      }
    }
  }

  if (await rateLimited("ws-user", user.id, config.wsUpgradeRateMaxPerUser, config.wsUpgradeRateWindowMs)) {
    return rejectUpgrade(socket, 429, "Too Many Requests");
  }

  const admission = manager.checkConnectionLimits(user.id, ip);
  if (!admission.ok) {
    return rejectUpgrade(socket, admission.status, admission.status === 429 ? "Too Many Requests" : "Service Unavailable");
  }

  const finalUser = user;
  const finalSessionId = authContext.sessionId;
  metrics.observe("ws_upgrade_ms", performance.now() - upgradeStart);

  wss.handleUpgrade(req, socket, head, (ws) => {
    const alive = { value: true };
    ws.on("pong", () => (alive.value = true));
    const beat = setInterval(() => {
      if (!alive.value) return ws.terminate();
      alive.value = false;
      ws.ping();
    }, HEARTBEAT_MS);
    ws.on("close", () => clearInterval(beat));
    ws.on("error", (err) => log.warn("socket error", { message: err.message }));
    manager.connect(ws, finalUser, finalSessionId, ip);
  });
});

server.on("error", (err: NodeJS.ErrnoException) => {
  log.error(err.code === "EADDRINUSE" ? `port ${config.port} is already in use` : "server error", err);
  process.exit(1);
});

try {
  await Promise.all([waitForRedis(), migrate()]);
  await manager.start();
  startGuestCleanupScheduler();
} catch (err) {
  log.error((err as Error).message);
  process.exit(1);
}
server.listen({ port: config.port, host: "0.0.0.0" }, () =>
  log.info(`chess server on http://0.0.0.0:${config.port}`, { instance: config.instanceId, durableMoves: config.durableMoves }),
);

let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info(`${signal} received, draining connections and checkpointing active games`);
  setTimeout(() => process.exit(0), 8000).unref();
  server.close();
  await manager.shutdown().catch((err) => log.error("shutdown failed", err));
  wss.close();
  await closeRedis();
  await repo.close().catch(() => undefined);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
