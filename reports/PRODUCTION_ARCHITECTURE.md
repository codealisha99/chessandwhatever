# Chess and Whatever (Gambit) — Hardened Production Architecture & Scaling Blueprint

**Date:** 2026-12-04  
**Verified Commits:** `3d40d73`, `4340b32`  
**Live Endpoints:** Frontend `https://gambit-mocha.vercel.app` | Edge Gateway & API `https://chessandwhatever.codealisha99.workers.dev`

---

## 1. Verified Production Topology

```mermaid
flowchart TB
  Client["Browser / Mobile SPA\n(React + Vite on Vercel)"]
  Edge["Cloudflare Worker\n(worker/index.ts)\nCORS + X-Forwarded-For + SPA Assets"]
  DO["Durable Object: GameServer\nidFromName('main')\nContainer lifecycle + image-change rotation"]

  subgraph Container["Cloudflare Container: gambit-gameserver (Node.js 24)"]
    HTTP["Express HTTP API\n(http.ts)\nAuth, Tickets, Health 503, /api/metrics"]
    WS["WebSocket Gateway\n(index.ts)\nZero-DB Ticket Upgrade + Rate/Conn Caps"]
    GM["GameManager + Game\n(GameManager.ts, Game.ts)\n5-State Move Flow + withGameLock + Local-First Fan-out"]
    Metrics["Observability\n(metrics.ts)\nEvent Loop + Histograms + Prometheus"]
    LocalRedis["Redis 7 (Embedded fallback\nwhen REDIS_URL unset)"]
  end

  ExtRedis["Optional External Managed Redis 7\n(Enabled by setting REDIS_URL)\nPresence, Queues, Tickets, Revocation, DLQ, Leases"]
  Neon["Neon PostgreSQL\nusers, sessions, active_games, games, password_resets"]

  Client -- "HTTPS /api/* + WSS /ws" --> Edge
  Edge --> DO
  DO -- "TCP :8080" --> HTTP
  DO -- "TCP :8080 (WS Upgrade)" --> WS
  HTTP --> GM
  WS --> GM
  HTTP --> Metrics
  GM --> LocalRedis
  GM -. "When REDIS_URL set" .-> ExtRedis
  HTTP -- "Single JOIN Auth" --> Neon
  GM -- "Synchronous active_games UPSERT\n+ ACID saveFinishedGame" --> Neon
```

### Deployed Resource Configuration
- **Cloudflare Worker (`wrangler.jsonc`):** `chessandwhatever`, `compatibility_date: 2026-11-01`, `nodejs_compat`, SQLite-backed Durable Object `GameServer`, container `gambit-gameserver` (`id: ad0dabe9c10f4ba28a9a3456a9baea95`).
- **Container Instance Tier:** Defaults to `basic` (`0.25 vCPU / 1 GiB RAM`), configurable via Worker env var `CONTAINER_INSTANCE` (`lite | basic | standard-1 | standard-2 | standard-3 | standard-4`) without code changes.
- **Database Pool:** `pg.Pool` (`max: PG_POOL_MAX`, default `20`), `statement_timeout: 5000 ms`, `connectionTimeoutMillis: 5000 ms`.
- **Redis Startup (`backend1/Dockerfile`):** Starts co-located `redis-server` **only** when `REDIS_URL` is unset; setting `REDIS_URL` switches cleanly to external managed Redis with zero code changes.

---

## 2. Request & Move Data Flows

### 2.1 Authenticated Connection & Zero-DB WebSocket Upgrade

```mermaid
sequenceDiagram
  participant C as Client
  participant W as CF Worker
  participant H as HTTP API (http.ts)
  participant R as Redis 7
  participant P as Neon PostgreSQL
  participant WS as WS Upgrade (index.ts)
  participant GM as GameManager

  C->>W: POST /api/auth/ticket (Bearer JWT)
  W->>H: Forward + CF-Connecting-IP
  H->>R: Rate limit check (60/min IP, 20/min user)
  H->>P: 1× SQL JOIN findUserWithSession(uid, sid)
  Note over H,P: Async throttled touchSession (every 60s)
  H->>R: SET gambit:ticket:<256-bit> {userId,sessionId,user,issuedAt} PX 30000
  H-->>C: 200 { ticket }

  C->>W: WSS /ws?ticket=...
  W->>WS: Forward Upgrade
  WS->>R: Rate limit check (120/min IP, 30/min user)
  WS->>R: GETDEL gambit:ticket:<token> (single-use atomic)
  WS->>R: revocation.isRevoked(uid, sid, issuedAt)
  Note over WS: 0 PostgreSQL queries! (1.21 ms p50 live)
  WS->>GM: checkConnectionLimits(uid, ip) [5/user, 100/IP, 2000 total]
  WS->>GM: connect(ws, preloadedUser, sid, ip)
  GM-->>C: hello (+ game_state resync if active game exists)
```

### 2.2 Authoritative Move Execution (`DURABLE_MOVES=true`)
1. **Receive & Throttle:** Per-socket token bucket (`12 msg/s`, 3 strikes → close `1008`) + `maxPayload = 8 KiB` + strict schema parsing (`parseClientMessage`).
2. **Serialize (`withGameLock`):** Per-game promise chain prevents concurrent move/resign/timeout interleaving.
3. **Validate & Stage (`Game.stageMove`):** Checks `clientMoveId` idempotency cache (last 32), verifies player color/turn/clock, validates move via `chess.js`, advances clock + increment, increments monotonic `snapshot.version`, serializes snapshot once (`serializeSnapshot()`). No socket output yet.
4. **Durable Commit (`repo.commitActiveGame`):** Synchronous UPSERT into PostgreSQL `active_games` guarded by `WHERE active_games.version < EXCLUDED.version` (2 attempts, `80 ms` backoff). On failure: `staged.rollback()` restores exact board/clocks/version and emits `move_rejected`.
5. **Finalize & Deliver (`staged.finalize` → `GameManager.deliver`):** Arms next turn timer, delivers immediately to local white/black/spectator sockets on single-instance deployments (bypassing Redis Pub/Sub loopback), and pipelines the hot Redis snapshot update in `this.outbox`.
6. **Game Completion (`onFinished`):** Records `game.id` in `recentlyFinished` synchronously (preventing stale DB fallback resurrection during WAN deletes), persists full rated `GameRecord` + ELO deltas + `DELETE FROM active_games` atomically in a single PostgreSQL transaction, with Redis DLQ (`gambit:dlq:games`) fallback on extended DB outages.

---

## 3. PostgreSQL Schema Evolution & Rollback Safety

### Additive Migration (`backend1/src/db.ts`)
Hardening introduces **one additive table** and **three partial indexes** — zero destructive changes, zero column drops, 100% backward-compatible with pre-hardening code:

```sql
CREATE TABLE IF NOT EXISTS active_games (
  id            TEXT PRIMARY KEY,
  white_id      TEXT NOT NULL,
  black_id      TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'active',
  snapshot_json JSONB NOT NULL,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS active_games_white
  ON active_games (white_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS active_games_black
  ON active_games (black_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS active_games_updated
  ON active_games (updated_at) WHERE status = 'active';
```

### Safe Rollback Procedure
- **Code rollback:** Re-deploying any pre-`3d40d73` commit works immediately with zero downtime and zero schema changes (older server versions ignore `active_games`).
- **Feature-flag rollback (no deploy needed):** Set Worker env `DURABLE_MOVES=0` to disable per-move PostgreSQL writes while retaining single-JOIN auth, zero-DB WS tickets, rate limits, connection caps, and `/api/metrics`.
- **Optional schema cleanup (only if permanently removing durability):** `DROP TABLE IF EXISTS active_games;` (never needed during incident rollback).

---

## 4. Observability Architecture (`backend1/src/metrics.ts`)

`GET /api/metrics` returns low-cardinality telemetry in JSON (default) or Prometheus text exposition format (`Accept: text/plain` or `?format=prometheus`):

- **Process & Runtime:** `uptimeSec`, `cpuPct`, `rssMb`, `heapUsedMb`, `heapTotalMb`, `eventLoopDelayMs` (`p50/p95/p99/max` via `perf_hooks.monitorEventLoopDelay`).
- **Gauges:** `ws_connections_active`, `ws_unique_users_active`, `active_games`, `owned_games_total`, `queue_depth`, `db_pool_total`, `db_pool_idle`, `db_pool_waiting`, `dlq_pending_games`.
- **Counters:** `moves_accepted_total`, `moves_rejected_total`, `moves_duplicate_total`, `moves_failed_persist_total`, `games_started_total`, `games_finished_total`, `games_recovered_total`, `dlq_enqueued_total`, `dlq_flushed_total`, `ws_connections_total`, `ws_disconnects_total`, `ws_limit_rejections_total`, `auth_failures_total`, `rate_limit_triggers_total`, `ticket_replay_attempts_total`, `unauthorized_game_actions_total`.
- **Rolling Histograms (`p50/p95/p99/max/avg/count`):** `move_validation_ms`, `move_commit_db_ms`, `move_commit_redis_ms`, `move_delivery_ms`, `auth_ticket_ms`, `ws_upgrade_ms`, `pg_query_ms`, `redis_op_ms`.

---

## 5. Horizontal Scaling & Sharding Roadmap (Zero Split-Brain)

The backend already supports multi-instance execution without split-brain via Redis lease ownership (`games.claim` `SET NX PX`, `games.renewMany` Lua CAS, `games.steal` CAS, `CH.instance(owner)` command forwarding, and `presence.isSingleInstance()` automatically switching fan-out to Redis Pub/Sub when `aliveInstances().length > 1`).

| Scaling Stage | Target Concurrency | Infrastructure Change | Code Changes Needed | Est. Monthly Infra Delta |
|---|---|---|---|---|
| **Stage 0 (Current Deployed)** | 50–150 users / 15–30 games | CF Container `basic` (`0.25 vCPU / 1 GiB`) + embedded Redis + Neon | None (already live) | Baseline (~$5–$10/mo active usage) |
| **Stage 1 (Vertical Upgrade + DB Co-location)** | 500–1,000 users / 250–500 games | Set `CONTAINER_INSTANCE=standard-2` (`1 vCPU / 2 GiB`) + co-locate Neon & DO region | Config/env only (`worker/index.ts` already reads `CONTAINER_INSTANCE`) | +$15–$35/mo (usage-billed when awake) |
| **Stage 2 (External Managed Redis)** | 1,000+ users + fast moves (`~5 ms`) | Provision regional Redis 7 (Upstash / Redis Cloud with AOF), set `REDIS_URL` secret | None (`Dockerfile` skips embedded Redis automatically when `REDIS_URL` is set) | +$10–$30/mo |
| **Stage 3 (Multi-Shard Horizontal Scale)** | 2,000–10,000+ users / 1,000–5,000+ games | Hash/shard DO names (`main-0`..`main-N` or regional `us`, `eu`, `ap`) behind shared external `REDIS_URL` + Neon read/write pooler | ~30 lines in `worker/index.ts` routing `/ws` consistently by user/region + `GameManager` already handles cross-instance game routing via `CH.instance(owner)` | Linear with active container shards |
