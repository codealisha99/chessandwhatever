import { randomInt } from "node:crypto";
import type { WebSocket } from "ws";
import { config } from "./config.ts";
import { repo, type User } from "./db.ts";
import { Game, viewOf, type GameSnapshot, type PlayerInfo } from "./Game.ts";
import { log } from "./logger.ts";
import { metrics } from "./metrics.ts";
import { parseClientMessage, parseTimeControl, TIME_CONTROLS, type ClientMessage, type Color } from "./protocol.ts";
import { bus, cache, CH, dlq, games, onRedisReady, presence, queue, rooms } from "./redis.ts";
import { retry } from "./retry.ts";

/**
 * Cluster-aware, durably backed game coordinator.
 *
 * - Sockets are local; on single-instance deployments events deliver directly in-process to avoid
 *   Redis Pub/Sub loopback overhead, while multi-instance clusters fan out over `ch:user:{uid}`
 *   and `ch:watch:{gid}`.
 * - Every accepted chess move is staged, durably committed to PostgreSQL `active_games` with
 *   optimistic version checking (`version`), and only then finalized, acknowledged, and written to
 *   Redis hot state. If PostgreSQL commit fails, in-memory state rolls back cleanly so accepted
 *   moves are never silently lost.
 * - On container crash/restart (even if co-located Redis is wiped), `recoverActiveGamesFromDb()`
 *   rehydrates all active games, exact clocks, and move histories from PostgreSQL.
 */

type GameCommand = ClientMessage | { type: "presence"; connected: boolean };
interface Envelope {
  gid: string;
  uid: string;
  msg: GameCommand;
}

interface Bucket {
  tokens: number;
  last: number;
  strikes: number;
}

const RATE_PER_SEC = 12;
const RATE_STRIKES_TO_CLOSE = 20;
/** don't buffer unboundedly for a client that stopped reading */
const MAX_BUFFERED_BYTES = 1 << 20;
const PLAYER_CACHE_TTL_MS = 30_000;

const GAME_ACTIONS = new Set(["move", "resign", "abort", "draw_offer", "draw_respond", "chat", "rematch_offer", "rematch_decline"]);

export class GameManager {
  private sockets = new Map<string, Set<WebSocket>>();
  private socketsByIp = new Map<string, Set<WebSocket>>();
  private socketIp = new WeakMap<WebSocket, string>();
  private totalSockets = 0;
  private userHandlers = new Map<string, (raw: string) => void>();
  private watching = new Map<WebSocket, string>();
  private watchHandlers = new Map<string, (raw: string) => void>();
  private buckets = new WeakMap<WebSocket, Bucket>();
  private sessionBySocket = new WeakMap<WebSocket, string>();
  private owned = new Map<string, Game>();
  private outbox = new Map<string, Promise<void>>();
  /** Serializes async move/state mutations per game so durable DB commits never interleave. */
  private gameLocks = new Map<string, Promise<void>>();
  /** Tracks recently finished game IDs so in-flight DB deletes never resurrect finished games on rapid requeue. */
  private recentlyFinished = new Map<string, number>();
  private playerCache = new Map<string, { info: PlayerInfo; at: number }>();
  private timer: NodeJS.Timeout | null = null;
  private takingOver = new Map<string, Promise<Game | null>>();
  private stopping = false;
  private ready = false;

  async start(): Promise<void> {
    await presence.heartbeat();
    await presence.aliveInstances();
    await bus.on(CH.instance(config.instanceId), (raw) => {
      const env = JSON.parse(raw) as Envelope;
      void this.onCommand(env);
    });
    onRedisReady(() => {
      if (!this.stopping) void this.rehydratePresence();
    });
    await this.recoverActiveGamesFromDb();
    this.ready = true;
    this.timer = setInterval(() => void this.tick(), config.heartbeatMs);
    void this.tick();
  }

  isReady(): boolean {
    return this.ready && !this.stopping;
  }

  private async rehydratePresence(): Promise<void> {
    try {
      await presence.heartbeat();
      await presence.addMany([...this.sockets.keys()]);
      await presence.aliveInstances();
      // Re-claim owned games and restore hot Redis snapshots if Redis was wiped
      for (const game of this.owned.values()) {
        if (game.status === "active") {
          await games.claim(game.id);
          await games.commit(game.stateRef as GameSnapshot, [], game.serializeSnapshot());
        }
      }
      log.info("rehydrated presence and active games after Redis ready", {
        users: this.sockets.size,
        games: this.owned.size,
      });
    } catch (err) {
      log.warn("rehydratePresence failed", { message: (err as Error).message });
    }
  }

  /** Rehydrates durable active games from PostgreSQL on startup (survives full container + Redis wipe). */
  async recoverActiveGamesFromDb(): Promise<number> {
    let recovered = 0;
    try {
      const snaps = await repo.loadActiveGames<GameSnapshot>();
      for (const snap of snaps) {
        if (!snap || snap.status !== "active" || this.owned.has(snap.id)) continue;
        // Skip games already actively owned by another healthy instance
        const existingOwner = await games.ownerOf(snap.id).catch(() => null);
        if (existingOwner && existingOwner !== config.instanceId) continue;
        const claimed = await games.claim(snap.id).catch(() => false);
        if (!claimed) continue;
        const game = this.adopt(snap);
        await games.commit(game.stateRef as GameSnapshot, [], game.serializeSnapshot()).catch(() => undefined);
        // Mark players offline until their sockets reconnect so abandon timers work accurately
        for (const id of [game.whiteId, game.blackId]) {
          const online = await presence.isOnline(id).catch(() => false);
          if (game.connected[game.colorOf(id)!] !== online) game.setConnected(id, online);
        }
        game.resume();
        recovered++;
        metrics.inc("games_recovered_total");
      }
      if (recovered > 0) log.info("recovered active games from PostgreSQL", { count: recovered });
    } catch (err) {
      log.warn("recoverActiveGamesFromDb failed", { message: (err as Error).message });
    }
    return recovered;
  }

  // ---------- connection admission & limits ----------

  checkConnectionLimits(userId: string, ip: string): { ok: true } | { ok: false; status: number; reason: string } {
    if (this.stopping) return { ok: false, status: 503, reason: "Server is restarting" };
    if (this.totalSockets >= config.maxWsTotal) {
      metrics.inc("ws_limit_rejections_total");
      return { ok: false, status: 503, reason: "Server connection capacity reached" };
    }
    const ipSet = this.socketsByIp.get(ip);
    const liveIpCount = ipSet ? this.countOpen(ipSet) : 0;
    if (liveIpCount >= config.maxWsPerIp) {
      metrics.inc("ws_limit_rejections_total");
      return { ok: false, status: 429, reason: "Too many concurrent connections from this IP" };
    }
    const userSet = this.sockets.get(userId);
    const liveUserCount = userSet ? this.countOpen(userSet) : 0;
    if (liveUserCount >= config.maxWsPerUser) {
      metrics.inc("ws_limit_rejections_total");
      return { ok: false, status: 429, reason: `Maximum ${config.maxWsPerUser} concurrent connections per account exceeded` };
    }
    return { ok: true };
  }

  private countOpen(set: Set<WebSocket>): number {
    let n = 0;
    for (const s of set) {
      if (s.readyState === s.OPEN || s.readyState === s.CONNECTING) n++;
    }
    return n;
  }

  // ---------- connections ----------

  connect(ws: WebSocket, userOrId: User | string, sessionId?: string, ip = "unknown"): void {
    const userId = typeof userOrId === "string" ? userOrId : userOrId.id;
    const preloadedUser = typeof userOrId === "string" ? null : userOrId;
    if (preloadedUser) this.cachePlayer(preloadedUser);

    this.buckets.set(ws, { tokens: RATE_PER_SEC, last: Date.now(), strikes: 0 });
    if (sessionId) this.sessionBySocket.set(ws, sessionId);
    this.socketIp.set(ws, ip);
    let ipSet = this.socketsByIp.get(ip);
    if (!ipSet) {
      ipSet = new Set();
      this.socketsByIp.set(ip, ipSet);
    }
    ipSet.add(ws);
    this.totalSockets++;
    metrics.inc("ws_connections_total");

    // serialise this socket's messages behind its setup, so nothing is processed before we're subscribed
    let chain: Promise<void> = this.attach(ws, userId, preloadedUser).catch((err) => {
      log.error("socket setup failed", err);
      ws.close(1011, "Setup failed");
    });
    ws.on("message", (data) => {
      if (!this.allow(ws)) return;
      const msg = parseClientMessage(data.toString());
      if (!msg) return this.sendTo(ws, { type: "error", message: "Malformed message" });
      chain = chain.then(() =>
        this.handle(ws, userId, msg).catch((err) => {
          log.error("message handler failed", err);
          this.sendTo(ws, { type: "error", message: "Something went wrong. Please try again." });
        }),
      );
    });
    ws.on("close", () => {
      metrics.inc("ws_disconnects_total");
      this.totalSockets = Math.max(0, this.totalSockets - 1);
      const sip = this.socketIp.get(ws);
      if (sip) {
        const set = this.socketsByIp.get(sip);
        set?.delete(ws);
        if (set && set.size === 0) this.socketsByIp.delete(sip);
      }
      chain = chain.then(() => this.detach(ws, userId)).catch((err) => log.error("socket teardown failed", err));
    });
  }

  revokeUserSessions(userId: string, sessionId?: string): void {
    const raw = JSON.stringify({ type: "session_revoked", sessionId });
    this.handleSessionRevokedLocal(userId, sessionId);
    if (!presence.isSingleInstance()) {
      bus.publish(CH.user(userId), raw);
    }
  }

  private handleSessionRevokedLocal(userId: string, sessionId?: string): void {
    for (const s of this.sockets.get(userId) ?? []) {
      if (!sessionId || this.sessionBySocket.get(s) === sessionId) {
        s.close(1008, "Session revoked");
      }
    }
  }

  private cachePlayer(u: User): void {
    this.playerCache.set(u.id, {
      info: { id: u.id, username: u.username, rating: u.rating, games: u.games, isGuest: u.isGuest },
      at: Date.now(),
    });
    if (this.playerCache.size > 5000) {
      const oldest = this.playerCache.keys().next().value;
      if (oldest) this.playerCache.delete(oldest);
    }
  }

  private isFinishedLocally(gid: string): boolean {
    const owned = this.owned.get(gid);
    if (owned && owned.status !== "active") return true;
    const at = this.recentlyFinished.get(gid);
    if (at !== undefined) {
      if (Date.now() - at < 5 * 60_000) return true;
      this.recentlyFinished.delete(gid);
    }
    return false;
  }

  private async activeGameOf(userId: string): Promise<string | null> {
    const gid = await games.activeOf(userId);
    if (gid && this.isFinishedLocally(gid)) return null;
    return gid;
  }

  private async attach(ws: WebSocket, userId: string, preloadedUser: User | null): Promise<void> {
    let set = this.sockets.get(userId);
    if (!set) {
      set = new Set();
      this.sockets.set(userId, set);
      // Fast path: avoid JSON.parse() on 99.999% of outbound user frames!
      const forward = (raw: string) => {
        if (raw.includes('"session_revoked"')) {
          try {
            const parsed = JSON.parse(raw) as { type?: string; sessionId?: string };
            if (parsed?.type === "session_revoked") {
              this.handleSessionRevokedLocal(userId, parsed.sessionId);
              return;
            }
          } catch {
            /* pass through */
          }
        }
        for (const s of this.sockets.get(userId) ?? []) this.sendRaw(s, raw);
      };
      this.userHandlers.set(userId, forward);
      await bus.on(CH.user(userId), forward);
      await presence.add(userId);
    }
    set.add(ws);

    const user = preloadedUser ?? (await repo.findUserById(userId));
    if (user) this.cachePlayer(user);
    this.sendTo(ws, { type: "hello", user, instance: config.instanceId, ...(await this.lobbyStatus(userId)) });

    let gid = await this.activeGameOf(userId);
    let snap: GameSnapshot | null = gid ? await games.load(gid) : null;
    if (snap && this.isFinishedLocally(snap.id)) {
      snap = null;
      gid = null;
    }
    // Durable PostgreSQL fallback if Redis was wiped (e.g. after container restart)
    if (!snap) {
      const dbSnap = await repo.findActiveGameForUser<GameSnapshot>(userId).catch(() => null);
      if (dbSnap && dbSnap.status === "active" && !this.isFinishedLocally(dbSnap.id)) {
        const redisSnap = await games.load(dbSnap.id).catch(() => null);
        if (!redisSnap || redisSnap.status === "active") {
          snap = dbSnap;
          gid = dbSnap.id;
          await this.takeoverFromSnapshot(dbSnap);
        }
      }
    }
    if (!gid || !snap || snap.status !== "active") return;
    this.sendTo(ws, { type: "game_state", game: viewOf(snap, userId, await games.watcherCount(gid)) });
    await this.route(gid, userId, { type: "presence", connected: true });
  }

  private async detach(ws: WebSocket, userId: string): Promise<void> {
    if (this.stopping) return;
    await this.unwatch(ws, userId);
    const set = this.sockets.get(userId);
    set?.delete(ws);
    if (!set || set.size > 0) return;

    this.sockets.delete(userId);
    const h = this.userHandlers.get(userId);
    this.userHandlers.delete(userId);
    if (h) await bus.off(CH.user(userId), h);
    await presence.remove(userId);

    // still connected through another instance? then nothing changes for them
    if (!presence.isSingleInstance() && (await presence.isOnline(userId))) return;
    await queue.leave(userId);
    await rooms.closeFor(userId);
    const gid = await this.activeGameOf(userId);
    if (gid) await this.route(gid, userId, { type: "presence", connected: false });
  }

  private allow(ws: WebSocket): boolean {
    const b = this.buckets.get(ws);
    if (!b) return false;
    const now = Date.now();
    b.tokens = Math.min(RATE_PER_SEC, b.tokens + ((now - b.last) / 1000) * RATE_PER_SEC);
    b.last = now;
    if (b.tokens >= 1) {
      b.tokens -= 1;
      b.strikes = 0;
      return true;
    }
    metrics.inc("rate_limit_triggers_total");
    if (++b.strikes >= RATE_STRIKES_TO_CLOSE) ws.close(1008, "Rate limit exceeded");
    return false;
  }

  private sendRaw(ws: WebSocket, raw: string): void {
    if (ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > MAX_BUFFERED_BYTES) {
      ws.close(1013, "Client too slow");
      return;
    }
    ws.send(raw);
  }

  private sendTo(ws: WebSocket, msg: object): void {
    this.sendRaw(ws, JSON.stringify(msg));
  }

  private sendLocalUser(uid: string, raw: string): boolean {
    const set = this.sockets.get(uid);
    if (!set || set.size === 0) return false;
    for (const s of set) this.sendRaw(s, raw);
    return true;
  }

  private sendLocalWatchers(gid: string, raw: string): void {
    for (const [s, g] of this.watching) {
      if (g === gid) this.sendRaw(s, raw);
    }
  }

  private toUser(uid: string, msg: object): void {
    const raw = JSON.stringify(msg);
    if (presence.isSingleInstance()) {
      this.sendLocalUser(uid, raw);
      return;
    }
    bus.publish(CH.user(uid), raw);
  }

  // ---------- routing ----------

  private async handle(ws: WebSocket, userId: string, msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case "ping":
        return this.sendTo(ws, { type: "pong", t: msg.t });
      case "queue":
        return this.enqueue(userId, msg.tc);
      case "cancel_queue":
        await queue.leave(userId);
        return this.pushLobby(userId);
      case "create_room":
        return this.createRoom(userId, msg.tc, msg.color);
      case "join_room":
        return this.joinRoom(userId, msg.code);
      case "cancel_room":
        await rooms.closeFor(userId);
        return this.pushLobby(userId);
      case "spectate":
        return this.spectate(ws, userId, msg.gameId);
      case "unspectate":
        return this.unwatch(ws, userId);
    }
    if (GAME_ACTIONS.has(msg.type) && "gameId" in msg) return this.route(msg.gameId, userId, msg);
  }

  /** Serializes async operations on a single game so durable DB commits and rollbacks never race. */
  private withGameLock<T>(gid: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.gameLocks.get(gid) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const cleanup = run.then(
      () => {
        if (this.gameLocks.get(gid) === cleanup) this.gameLocks.delete(gid);
      },
      () => {
        if (this.gameLocks.get(gid) === cleanup) this.gameLocks.delete(gid);
      },
    );
    this.gameLocks.set(gid, cleanup);
    return run;
  }

  /** Run a command on the game's owner — locally, via pub/sub, or by adopting an orphaned game. */
  private async route(gid: string, uid: string, msg: GameCommand): Promise<void> {
    const local = this.owned.get(gid);
    if (local) return this.withGameLock(gid, () => this.apply(local, uid, msg));
    const owner = await games.ownerOf(gid);
    if (owner && owner !== config.instanceId) {
      const received = await bus.deliver(CH.instance(owner), { gid, uid, msg } satisfies Envelope);
      if (received > 0) return;
      log.warn("owner unreachable, taking over", { id: gid, owner });
      await games.steal(gid, owner);
    }
    const adopted = await this.takeover(gid);
    if (adopted) return this.withGameLock(gid, () => this.apply(adopted, uid, msg));
    if (msg.type !== "presence") this.toUser(uid, { type: "error", message: "That game is no longer available." });
  }

  private async onCommand({ gid, uid, msg }: Envelope): Promise<void> {
    const game = this.owned.get(gid) ?? (await this.takeover(gid));
    if (game) await this.withGameLock(gid, () => this.apply(game, uid, msg));
    else if (msg.type !== "presence") this.toUser(uid, { type: "error", message: "That game is no longer available." });
  }

  /** Owner-side: actually mutate the game (always executed under `withGameLock`). */
  private async apply(game: Game, uid: string, msg: GameCommand): Promise<void> {
    if (!game.colorOf(uid)) {
      if (msg.type !== "presence") metrics.inc("unauthorized_game_actions_total");
      return;
    }
    switch (msg.type) {
      case "presence":
        game.setConnected(uid, msg.connected);
        if (msg.connected) this.toUser(uid, { type: "game_state", game: game.view(uid, await games.watcherCount(game.id)) });
        return;
      case "move":
        return this.applyMove(game, uid, msg.move, msg.clientMoveId);
      case "resign":
        game.resign(uid);
        return;
      case "abort":
        game.abort(uid);
        return;
      case "draw_offer":
        game.offerDraw(uid);
        return;
      case "draw_respond":
        game.respondDraw(uid, msg.accept);
        return;
      case "chat":
        game.addChat(uid, msg.text);
        return;
      case "rematch_offer":
        return this.rematch(game, uid);
      case "rematch_decline":
        return this.declineRematch(game, uid);
    }
  }

  /**
   * Explicit 5-state move workflow:
   * 1. Received -> 2. Validated (`stageMove`) -> 3. Durably Committed (PostgreSQL `active_games`) ->
   * 4. Acknowledged (`finalize` / emit) -> 5. Delivered to opponent & spectators.
   */
  private async applyMove(
    game: Game,
    uid: string,
    move: { from: string; to: string; promotion?: "q" | "r" | "b" | "n" },
    clientMoveId?: string,
  ): Promise<void> {
    const moveStart = performance.now();
    const tVal = performance.now();
    const staged = game.stageMove(uid, move, clientMoveId);
    metrics.observe("move_validation_ms", performance.now() - tVal);

    if (staged.kind === "duplicate") {
      metrics.inc("moves_duplicate_total");
      this.toUser(uid, staged.event);
      return;
    }
    if (staged.kind === "rejected") {
      metrics.inc("moves_rejected_total");
      this.toUser(uid, {
        type: "move_rejected",
        gameId: game.id,
        reason: staged.reason,
        game: game.view(uid, await games.watcherCount(game.id)),
      });
      return;
    }

    // Step 3: Durable commit to PostgreSQL before acknowledging or broadcasting!
    if (config.durableMoves) {
      const committed = await this.commitDurableSnapshot(
        game.id,
        game.whiteId,
        game.blackId,
        staged.version,
        staged.status,
        staged.snapshotJson,
      );
      if (!committed) {
        staged.rollback();
        metrics.inc("moves_failed_persist_total");
        this.toUser(uid, {
          type: "move_rejected",
          gameId: game.id,
          reason: "Could not persist move — please try again.",
          game: game.view(uid, await games.watcherCount(game.id)),
        });
        return;
      }
    }

    // Step 4 & 5: Finalize timers, emit acknowledgment & opponent delivery
    staged.finalize();
    metrics.inc("moves_accepted_total");
    metrics.observe("move_delivery_ms", performance.now() - moveStart);
  }

  private async commitDurableSnapshot(
    id: string,
    whiteId: string,
    blackId: string,
    version: number,
    status: string,
    snapshotJson: string,
  ): Promise<boolean> {
    const t0 = performance.now();
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await repo.commitActiveGame(id, whiteId, blackId, version, status, snapshotJson);
        metrics.observe("move_commit_db_ms", performance.now() - t0);
        return true;
      } catch (err) {
        log.warn(`durable active_game commit failed (attempt ${attempt + 1})`, {
          id,
          version,
          message: (err as Error).message,
        });
        if (attempt === 0) await new Promise((r) => setTimeout(r, 80));
      }
    }
    return false;
  }

  // ---------- ownership ----------

  private adopt(snapshot: GameSnapshot): Game {
    const game: Game = new Game(snapshot, (msg, to) => this.deliver(game, msg, to), (g) => this.onFinished(g));
    this.owned.set(game.id, game);
    return game;
  }

  private async takeoverFromSnapshot(snap: GameSnapshot): Promise<Game | null> {
    const existing = this.owned.get(snap.id);
    if (existing) return existing;
    const claimed = (await games.claim(snap.id).catch(() => false)) || (await games.ownerOf(snap.id).catch(() => null)) === config.instanceId;
    if (!claimed) return null;
    const game = this.adopt(snap);
    await games.commit(game.stateRef as GameSnapshot, [], game.serializeSnapshot()).catch(() => undefined);
    if (game.status === "active") game.resume();
    else this.scheduleEviction(game);
    return game;
  }

  /** Adopt a game whose owner is gone (checks Redis first, then PostgreSQL `active_games`). */
  private takeover(gid: string): Promise<Game | null> {
    const pending = this.takingOver.get(gid);
    if (pending) return pending;
    const attempt = (async () => {
      if (this.isFinishedLocally(gid)) return this.owned.get(gid) ?? null;
      const snap = (await games.load(gid)) ?? (await repo.findActiveGameById<GameSnapshot>(gid).catch(() => null));
      if (!snap) {
        await games.dropLive(gid);
        return null;
      }
      const claimed = (await games.claim(gid)) || (await games.ownerOf(gid)) === config.instanceId;
      if (!claimed) return null;
      const existing = this.owned.get(gid);
      if (existing) return existing;
      const game = this.adopt(snap);
      log.info("adopted game", { id: gid, status: snap.status, moves: snap.moves.length });
      if (game.status === "active") {
        for (const id of [game.whiteId, game.blackId]) {
          const online = await presence.isOnline(id);
          if (game.connected[game.colorOf(id)!] !== online) game.setConnected(id, online);
        }
        game.resume();
      } else {
        this.scheduleEviction(game);
      }
      return game;
    })().finally(() => this.takingOver.delete(gid));
    this.takingOver.set(gid, attempt);
    return attempt;
  }

  /**
   * Publish an event and commit the Redis hot snapshot in order per game.
   * On single-instance deployments, delivers directly to local sockets without Redis Pub/Sub loopback.
   */
  private deliver(game: Game, msg: object, to?: string): void {
    const payload = JSON.stringify(msg);
    const snapshotJson = game.serializeSnapshot();
    const snapMeta = game.stateRef as GameSnapshot;
    const single = presence.isSingleInstance();

    if (single) {
      // Deliver immediately to local sockets (zero Redis Pub/Sub loopback!)
      if (to) {
        this.sendLocalUser(to, payload);
      } else {
        this.sendLocalUser(game.whiteId, payload);
        this.sendLocalUser(game.blackId, payload);
        this.sendLocalWatchers(game.id, payload);
      }
    }

    const publishes: [string, string][] = single
      ? []
      : (to ? [CH.user(to)] : [CH.user(game.whiteId), CH.user(game.blackId), CH.watch(game.id)]).map((ch) => [ch, payload]);

    const prev = this.outbox.get(game.id) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const t0 = performance.now();
        await games.commit(snapMeta, publishes, snapshotJson);
        metrics.observe("move_commit_redis_ms", performance.now() - t0);
      })
      .catch((err) => log.error(`commit failed for game ${game.id}`, err));
    this.outbox.set(game.id, next);
  }

  private onFinished(game: Game): void {
    log.info("game finished", { id: game.id, ...game.result });
    metrics.inc("games_finished_total");
    this.recentlyFinished.set(game.id, Date.now());
    if (this.recentlyFinished.size > 5000) {
      const cutoff = Date.now() - 5 * 60_000;
      for (const [id, at] of this.recentlyFinished) {
        if (at < cutoff) this.recentlyFinished.delete(id);
      }
    }
    this.playerCache.delete(game.whiteId);
    this.playerCache.delete(game.blackId);

    if (game.record) {
      // Idempotent ACID save (inserts into `games`, updates ratings, deletes from `active_games`).
      const record = game.record;
      retry(`saving game ${game.id}`, async () => {
        const saved = await repo.saveFinishedGame(record);
        if (saved) await cache.invalidateStatsAndLeaderboard();
        return saved;
      }).catch(async (err) => {
        log.error(`gave up immediate save for game ${game.id}, enqueuing to Redis DLQ`, err);
        await dlq.pushGame(record);
      });
    } else if (config.durableMoves) {
      // Aborted game: remove from active_games cleanly
      void repo.deleteActiveGame(game.id).catch((err) => log.warn(`deleteActiveGame(${game.id}) failed`, err));
    }
    this.scheduleEviction(game);
  }

  private scheduleEviction(game: Game): void {
    // keep finished games briefly for rematches
    setTimeout(() => {
      if (this.owned.get(game.id) !== game) return;
      game.dispose();
      this.owned.delete(game.id);
      this.outbox.delete(game.id);
      void games.release(game.id);
    }, config.finishedGameTtlMs).unref();
  }

  /** Pipelined cluster heartbeat — 3 batched Redis round-trips instead of O(N_users + N_games). */
  private async tick(): Promise<void> {
    try {
      await presence.heartbeat();
      await presence.addMany([...this.sockets.keys()]);
      await presence.aliveInstances();

      const ownedIds = [...this.owned.keys()];
      if (ownedIds.length > 0) {
        const renewed = await games.renewMany(ownedIds);
        for (let i = 0; i < ownedIds.length; i++) {
          if (renewed[i]) continue;
          const gid = ownedIds[i]!;
          if (await games.claim(gid)) continue;
          const game = this.owned.get(gid);
          if (!game) continue;
          log.warn("lost ownership of game", { id: gid });
          game.dispose();
          this.owned.delete(gid);
        }
      }

      // Batched orphan adoption check (single MGET instead of N sequential GETs)
      const liveIds = await games.liveIds(500);
      const unowned = liveIds.filter((gid) => !this.owned.has(gid));
      if (unowned.length > 0) {
        const owners = await games.ownersOf(unowned);
        for (let i = 0; i < unowned.length; i++) {
          if (!owners[i]) await this.takeover(unowned[i]!);
        }
      }

      // Flush finished-game Dead-Letter Queue if PostgreSQL recovered after an extended outage
      await this.flushGameDlq();
    } catch (err) {
      log.warn("cluster tick failed", { message: (err as Error).message });
    }
  }

  private async flushGameDlq(): Promise<void> {
    for (let i = 0; i < 10; i++) {
      const rec = await dlq.popGame();
      if (!rec) return;
      try {
        const saved = await repo.saveFinishedGame(rec);
        if (saved) await cache.invalidateStatsAndLeaderboard();
        metrics.inc("dlq_flushed_total");
        log.info("flushed finished game from DLQ to PostgreSQL", { id: rec.id });
      } catch (err) {
        // Re-enqueue and wait for next tick
        await dlq.pushGame(rec);
        log.warn("DLQ flush retry deferred", { id: rec.id, message: (err as Error).message });
        return;
      }
    }
  }

  // ---------- lobby ----------

  private async lobbyStatus(userId: string) {
    const [queuedFor, room] = await Promise.all([queue.of(userId), rooms.of(userId)]);
    return { queuedFor, room };
  }

  private async pushLobby(userId: string): Promise<void> {
    this.toUser(userId, { type: "lobby", ...(await this.lobbyStatus(userId)) });
  }

  /** If the user is mid-game, re-send it instead of starting something new. */
  private async redirectIfPlaying(userId: string): Promise<boolean> {
    const gid = await this.activeGameOf(userId);
    let snap = gid ? await games.load(gid) : null;
    if (snap && this.isFinishedLocally(snap.id)) snap = null;
    if (!snap) {
      const dbSnap = await repo.findActiveGameForUser<GameSnapshot>(userId).catch(() => null);
      if (dbSnap && dbSnap.status === "active" && !this.isFinishedLocally(dbSnap.id)) {
        const redisSnap = await games.load(dbSnap.id).catch(() => null);
        if (!redisSnap || redisSnap.status === "active") {
          snap = dbSnap;
          await this.takeoverFromSnapshot(dbSnap);
        }
      }
    }
    if (!snap || snap.status !== "active") return false;
    this.toUser(userId, { type: "game_state", game: viewOf(snap, userId, await games.watcherCount(snap.id)) });
    return true;
  }

  private async enqueue(userId: string, tc: string): Promise<void> {
    if (await this.redirectIfPlaying(userId)) return;
    await Promise.all([queue.leave(userId), rooms.closeFor(userId)]);
    for (let tries = 0; tries < 20; tries++) {
      const opponent = await queue.match(userId, tc);
      if (!opponent) return this.pushLobby(userId);
      const oppOnline = this.sockets.has(opponent) || (await presence.isOnline(opponent));
      if (opponent === userId || !oppOnline || (await this.activeGameOf(opponent))) continue;
      const [w, b] = randomInt(2) === 0 ? [userId, opponent] : [opponent, userId];
      if (await this.startGame(w, b, tc)) return;
    }
    await this.pushLobby(userId);
  }

  private async createRoom(userId: string, tc: string, color: Color | "random"): Promise<void> {
    if (await this.redirectIfPlaying(userId)) return;
    await queue.leave(userId);
    await rooms.closeFor(userId);
    await rooms.create(userId, tc, color);
    await this.pushLobby(userId);
  }

  private async joinRoom(userId: string, code: string): Promise<void> {
    if (await this.redirectIfPlaying(userId)) return;
    const fail = (message: string) => this.toUser(userId, { type: "error", message });
    const peek = await rooms.peek(code);
    const hostOnline = peek ? this.sockets.has(peek.hostId) || (await presence.isOnline(peek.hostId)) : false;
    if (!peek || !hostOnline) return fail("That invite has expired or does not exist.");
    if (peek.hostId === userId) return fail("Share this link with a friend — you can't join your own room.");
    if (await this.activeGameOf(peek.hostId)) return fail("Your friend is already in another game.");
    const room = await rooms.take(code);
    if (!room) return fail("Someone else just joined that invite.");
    await queue.leave(userId);
    await rooms.closeFor(userId);
    const hostWhite = room.color === "white" || (room.color === "random" && randomInt(2) === 0);
    await this.startGame(hostWhite ? room.hostId : userId, hostWhite ? userId : room.hostId, room.tc);
  }

  // ---------- games ----------

  private async playerInfo(userId: string): Promise<PlayerInfo | null> {
    const cached = this.playerCache.get(userId);
    if (cached && Date.now() - cached.at < PLAYER_CACHE_TTL_MS) return cached.info;
    const u = await repo.findUserById(userId);
    if (!u) return null;
    this.cachePlayer(u);
    return { id: u.id, username: u.username, rating: u.rating, games: u.games, isGuest: u.isGuest };
  }

  private async startGame(whiteId: string, blackId: string, tcId: string): Promise<Game | null> {
    const tc = parseTimeControl(tcId);
    const [white, black] = await Promise.all([this.playerInfo(whiteId), this.playerInfo(blackId)]);
    if (!tc || !white || !black) {
      log.warn("could not start game", { whiteId, blackId, tcId });
      return null;
    }
    await Promise.all([whiteId, blackId].flatMap((id) => [queue.leave(id), rooms.closeFor(id)]));
    const game: Game = new Game({ white, black, tc }, (msg, to) => this.deliver(game, msg, to), (g) => this.onFinished(g));
    this.owned.set(game.id, game);
    await games.claim(game.id);
    if (config.durableMoves) {
      await this.commitDurableSnapshot(game.id, whiteId, blackId, game.version, "active", game.serializeSnapshot());
    }
    game.start();
    for (const id of [whiteId, blackId]) {
      const online = this.sockets.has(id) || (await presence.isOnline(id));
      if (!online) game.setConnected(id, false);
    }
    metrics.inc("games_started_total");
    log.info("game started", { id: game.id, white: white.username, black: black.username, tc: tcId });
    return game;
  }

  private async spectate(ws: WebSocket, userId: string, gid: string): Promise<void> {
    const snap = (await games.load(gid)) ?? (await repo.findActiveGameById<GameSnapshot>(gid).catch(() => null));
    if (!snap) return this.sendTo(ws, { type: "spectate_missing", gameId: gid });
    const isPlayer = userId === snap.white.id || userId === snap.black.id;
    let count = await games.watcherCount(gid);
    if (!isPlayer && this.watching.get(ws) !== gid) {
      if (count >= config.maxWatchersPerGame) {
        metrics.inc("ws_limit_rejections_total");
        return this.sendTo(ws, { type: "error", message: "This game has reached the spectator limit." });
      }
      await this.unwatch(ws, userId);
      this.watching.set(ws, gid);
      if (!this.watchHandlers.has(gid)) {
        const forward = (raw: string) => {
          this.sendLocalWatchers(gid, raw);
        };
        this.watchHandlers.set(gid, forward);
        await bus.on(CH.watch(gid), forward);
      }
      count = await games.watch(gid, userId);
      this.announceSpectators(snap, count);
    }
    const fresh = (await games.load(gid)) ?? snap;
    this.sendTo(ws, { type: "game_state", game: viewOf(fresh, userId, count) });
  }

  private async unwatch(ws: WebSocket, userId: string): Promise<void> {
    const gid = this.watching.get(ws);
    if (!gid) return;
    this.watching.delete(ws);
    if (![...this.watching.values()].includes(gid)) {
      const h = this.watchHandlers.get(gid);
      this.watchHandlers.delete(gid);
      if (h) await bus.off(CH.watch(gid), h);
    }
    const count = await games.unwatch(gid, userId);
    const snap = await games.load(gid);
    if (snap) this.announceSpectators(snap, count);
  }

  private announceSpectators(snap: GameSnapshot, count: number): void {
    const msg = JSON.stringify({ type: "spectators", gameId: snap.id, count });
    if (presence.isSingleInstance()) {
      this.sendLocalUser(snap.white.id, msg);
      this.sendLocalUser(snap.black.id, msg);
      this.sendLocalWatchers(snap.id, msg);
      return;
    }
    for (const ch of [CH.user(snap.white.id), CH.user(snap.black.id), CH.watch(snap.id)]) bus.publish(ch, msg);
  }

  private async rematch(game: Game, userId: string): Promise<void> {
    const color = game.colorOf(userId)!;
    if (game.status !== "finished") return;
    const opponentId = color === "white" ? game.blackId : game.whiteId;
    if ((await this.activeGameOf(userId)) || (await this.activeGameOf(opponentId))) {
      return this.toUser(userId, { type: "error", message: "Rematch unavailable — a player is already in another game." });
    }
    if (game.rematchFrom && game.rematchFrom !== color) {
      game.rematchFrom = null;
      await this.startGame(game.blackId, game.whiteId, game.tcId); // colours swap
      return;
    }
    const oppOnline = this.sockets.has(opponentId) || (await presence.isOnline(opponentId));
    if (!oppOnline) return this.toUser(userId, { type: "error", message: "Your opponent has left." });
    game.rematchFrom = color;
    this.deliver(game, { type: "rematch", gameId: game.id, from: color });
  }

  private declineRematch(game: Game, userId: string): void {
    const color = game.colorOf(userId)!;
    if (!game.rematchFrom || game.rematchFrom === color) return;
    game.rematchFrom = null;
    this.deliver(game, { type: "rematch", gameId: game.id, from: null, declinedBy: color });
  }

  // ---------- public queries & observability (HTTP) ----------

  async liveGames() {
    const snaps = (await games.loadMany(await games.liveIds())).filter((s) => s.status === "active");
    const counts = await Promise.all(snaps.map((s) => games.watcherCount(s.id)));
    return snaps.map((s, i) => {
      const v = viewOf(s, null, counts[i]!);
      return { id: s.id, tc: v.tc, white: v.white, black: v.black, ply: s.moves.length, fen: s.fen, spectators: v.spectators };
    });
  }

  async stats() {
    const [online, playing, waitingBy, instances] = await Promise.all([
      presence.onlineCount(),
      games.liveCount(),
      queue.waiting(TIME_CONTROLS),
      presence.aliveInstances(),
    ]);
    const waiting = Object.values(waitingBy).reduce((a, b) => a + b, 0);
    return { online, playing, waiting, waitingBy, instances: instances.length };
  }

  async metricsGauges(): Promise<Record<string, number>> {
    const pool = repo.poolStats();
    const [waitingBy, dlqSize] = await Promise.all([
      queue.waiting(TIME_CONTROLS).catch(() => ({})),
      dlq.size().catch(() => 0),
    ]);
    const queueDepth = Object.values(waitingBy).reduce((a, b) => a + b, 0);
    let activeGames = 0;
    for (const g of this.owned.values()) if (g.status === "active") activeGames++;
    return {
      ws_connections_active: this.totalSockets,
      ws_unique_users_active: this.sockets.size,
      active_games: activeGames,
      owned_games_total: this.owned.size,
      queue_depth: queueDepth,
      db_pool_total: pool.total,
      db_pool_idle: pool.idle,
      db_pool_waiting: pool.waiting,
      dlq_pending_games: dlqSize,
    };
  }

  isOnline(userId: string): Promise<boolean> {
    if (this.sockets.has(userId)) return Promise.resolve(true);
    return presence.isOnline(userId);
  }

  /** Drain in-flight commits, checkpoint active games to PostgreSQL, release leases, and close sockets cleanly. */
  async shutdown(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    if (this.timer) clearInterval(this.timer);
    await Promise.allSettled([...this.gameLocks.values(), ...this.outbox.values()]);
    for (const [gid, game] of this.owned) {
      if (config.durableMoves && game.status === "active") {
        await repo
          .commitActiveGame(gid, game.whiteId, game.blackId, game.version, "active", game.serializeSnapshot())
          .catch(() => undefined);
      }
      game.dispose();
      await games.release(gid).catch(() => undefined);
    }
    this.owned.clear();
    await presence.leave().catch(() => undefined);
    for (const set of this.sockets.values()) for (const ws of set) ws.close(1012, "Server restarting");
  }
}
