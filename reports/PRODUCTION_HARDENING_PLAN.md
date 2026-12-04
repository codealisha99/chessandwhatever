# Chess and Whatever (Gambit) — Production Hardening & Performance Optimization Plan

**Date:** 2026-12-04  
**Baseline Commit:** `0637a75`  
**Baseline Measurements:** `reports/CHESS_AND_WHATEVER_BENCHMARK_RESULTS.json`  
**Production Endpoints:** `https://gambit-mocha.vercel.app` (Vercel) · `https://chessandwhatever.codealisha99.workers.dev` (Cloudflare Workers + Container `gambit-gameserver`)

---

## 1. Verified Current Architecture

Inspection of `wrangler.jsonc`, `worker/index.ts`, `backend1/Dockerfile`, and `backend1/src/*` establishes the exact deployed topology:

- **Frontend:** React 19 + Vite 8 + TypeScript SPA on Vercel (`https://gambit-mocha.vercel.app`) and Cloudflare Workers Assets (`frontend/dist`).
- **Edge Gateway:** Plain Cloudflare Worker (`worker/index.ts`, no Hono) forwarding `/api/*`, `/ws`, and `/health` to a singleton Durable Object (`env.GAME.idFromName("main")`).
- **Game Server Container:** Single Cloudflare Container `gambit-gameserver` (`instance: "basic"`, `0.25 vCPU`, `1 GiB RAM`, 2-hour inactivity timeout) running `node:24-alpine` (`backend1/src/index.ts`) on port `8080`.
- **State / Coordination:** Redis 7 runs **inside the same container** (`redis-server --save '' --appendonly no --daemonize yes` on `localhost:6379`). All active games, queues, and WS tickets are ephemeral in container RAM.
- **Persistent Database:** External Neon PostgreSQL (`pg.Pool({ max: 10 })`) storing `users`, `sessions`, `games` (completed games only), `provider_identities`, and `password_reset_tokens`.

### Current Chess Move Hot-Path Trace & Overhead

`Client WS` → `Cloudflare Edge` → `Durable Object TCP Proxy` → `GameManager.connect` (token bucket + `parseClientMessage` + serial promise chain) → `GameManager.route` → `Game.move` (`chess.js` `0.04 ms`) → `GameManager.deliver` (**`structuredClone(this.s)`** + `JSON.stringify(snapshot)` + Redis `MULTI` `SET` + `ZADD` + 2×`SET` + **3×`PUBLISH`**) → `Redis sub` → `GameManager.attach forward()` (**`JSON.parse(raw)` on every outbound frame** just to check `session_revoked`) → `ws.send(raw)` → `Client`.

---

## 2. Verified Root Causes & Dependency Map

| Priority | Problem | Verified Root Cause | Baseline Evidence |
| :---: | :--- | :--- | :--- |
| **P0** | CPU saturation & multi-second p95 under `0.25 vCPU` | Per-move `structuredClone` + double JSON stringify + redundant Redis Pub/Sub loopback + **`JSON.parse()` on every outbound message** in `forward()` + sequential `O(N)` `tick()` heartbeat + 6 Postgres queries per WS connect | `1,612–2,008 ms` p95 move delivery & `983.3 msg/s` cap on `0.25 vCPU` container (vs `76.39 ms` / `18,874 msg/s` unconstrained); `125 MB` RAM peak |
| **P0** | 100% active-game loss on container crash/deploy/sleep | Active games live only in Node heap + in-container ephemeral Redis (`--save '' --appendonly no`); PostgreSQL only written on game finish; `deliver()` swallows Redis errors silently | Fault Test 1 & 2: `redisSnapshotPreservedAfterEphemeralRestart: false`; `0` lost moves only when Redis survives externally |
| **P0** | Auth & WebSocket security gaps | `POST /api/auth/ticket` has zero rate limiting; single user can open unlimited concurrent WebSockets; no per-IP/global WS connection caps | Security Audit: `35/35` rapid `/api/auth/ticket` returned `200`; `15/15` concurrent WS opened by 1 user |
| **P1** | `1,187.54 ms` live `POST /api/auth/ticket` p95 | `authSession()` executes **3 sequential Neon DB queries** (`findUserById`, `isSessionActive`, `findSession`); WS `upgrade` + `attach()` execute **3 more DB queries** (`6` total per WS connect on `pool.max = 10`) | Live prod probe: `/api/auth/ticket` p50 `1,000.26 ms`, p95 `1,187.54 ms`; WS connect p95 `608.05 ms` |
| **P1** | Single-instance scaling ceiling & Redis restart presence blackhole | Singleton DO (`idFromName("main")`), sequential `tick()` (`1,500` serial awaits at 1k users), `/health` reports `200 OK` while `instances: 0` or DB/Redis unhealthy | Fault Test 1: `/health` 200 in `398.2 ms`, functional recovery delayed `2,458.7 ms` (up to `5s` prod) |
| **P2** | Limited production observability | Unstructured `console` logs only; no event-loop delay, latency histograms, pool gauges, or security counters | Manual external probing required to surface bottlenecks |

### Dependency Map

```text
Frontend (Vercel SPA)
  ├─ HTTPS /api/* ──► Cloudflare Worker (CORS, IP forwarding, DO routing)
  └─ WSS /ws ────────► GameServer Durable Object (readiness, cold recovery)
                         └─ TCP :8080 ──► Node.js 24 Game Server
                                            ├─► PostgreSQL (Neon): users, sessions, games, [NEW] active_games (durable source of truth)
                                            └─► Redis 7 (in-container OR external REDIS_URL): cache, queues, tickets, rate limits, pub/sub, DLQ
```

---

## 3. Proposed Architecture & Engineering Changes

### 3.1 P0 — Durable Game State & Atomic Move Acceptance (`Option B/C Hybrid`)

PostgreSQL becomes the durable source of truth for active games (compatible with both in-container Redis today and external managed Redis tomorrow):

- **Non-destructive migration (`CREATE TABLE IF NOT EXISTS active_games`):**
  - Columns: `id TEXT PRIMARY KEY`, `white_id TEXT`, `black_id TEXT`, `version INTEGER NOT NULL DEFAULT 0`, `status TEXT NOT NULL DEFAULT 'active'`, `snapshot JSONB NOT NULL`, `updated_at BIGINT NOT NULL`.
  - Partial indexes on `white_id` and `black_id` where `status = 'active'` for fast crash-recovery and reconnect lookup.
- **Explicit 5-State Move Lifecycle:**
  1. **Received:** Frame passes WS rate limiter + schema validation (`parseClientMessage`, supporting optional `clientMoveId` idempotency key).
  2. **Validated:** `Game.validateAndApplyMove()` verifies active status, color, turn, clock flag, and `chess.js` legality, capturing rollback state before mutating.
  3. **Committed (Durable):** Optimistic-versioned atomic write to PostgreSQL `active_games` (`WHERE id = $1 AND version = $expected` / upsert on game start) with serialized snapshot JSON reused for Redis hot state. If PostgreSQL commit fails after brief retry, **in-memory state rolls back cleanly** and the client receives `move_rejected` (`"Move could not be saved — please retry"`), guaranteeing **0 unpersisted accepted moves** and **0 silent memory/DB divergence**.
  4. **Acknowledged:** Once durably committed, sender receives `move` confirmation (and idempotent re-ACK on duplicate `clientMoveId`).
  5. **Delivered to Opponent:** Opponent & spectators receive `move` frame (local direct delivery when single-instance, or Redis Pub/Sub across multi-instance clusters).
- **Crash & Container-Restart Recovery:**
  - `GameManager.start()` runs `recoverActiveGamesFromDb()` to re-hydrate all active games from PostgreSQL `active_games` into memory + Redis, re-claiming ownership and re-arming exact clocks/abandon timers (`game.resume()`).
  - `attach()` and `redirectIfPlaying()` fall back to `repo.findActiveGameForUser(userId)` if Redis was wiped.
  - On game completion, `repo.saveFinishedGame()` atomically inserts into `games`, updates Elo ratings, and deletes from `active_games` inside one ACID transaction; if Postgres is temporarily down, failed finished records enter a Redis DLQ (`gambit:dlq:games`) flushed on `tick()`.

### 3.2 P0 — CPU Hot-Path Elimination

- **Zero `JSON.parse` on outbound user frames:** Replace `JSON.parse(raw)` inside `GameManager.attach()` `forward()` with a fast string check (`raw.includes('"session_revoked"')`) or dedicated revocation handling — eliminating 100% of redundant outbound JSON parsing!
- **Eliminate `structuredClone(this.s)` on every move:** Serialize snapshot JSON once per transition directly from `Game.serializeSnapshot()` and reuse the exact JSON string for both PostgreSQL and Redis.
- **Local-first delivery on single-instance deployments:** When `presence.isSingleInstance()`, deliver outbound frames directly to local `this.sockets.get(uid)` in memory instead of round-tripping through Redis `PUBLISH` → `sub` → Node, while still writing the Redis hot snapshot (`SET`) and using Redis Pub/Sub automatically whenever `aliveInstances > 1`.
- **Pipelined `tick()` heartbeat:** Replace `1,500+` sequential `await` calls with **3 batched Redis pipelines** (`SADD`, pipelined `renewIfEquals`, batched `MGET`).
- **Immediate presence rehydration on Redis reconnect:** Attach `redis.on("ready")` hook so Redis restarts re-register `gambit:instances` and local users immediately (`< 100 ms` instead of `2.5–5.0 s`).
- **Fast `chess.js` check avoidance:** Avoid redundant PGN header/export work until game finish; keep authoritative `chess.js` move legality and draw/mate detection 100% intact.

### 3.3 P0 — Authentication & WebSocket Security Controls

- **Distributed Redis rate limiting on `POST /api/auth/ticket`:** Per-IP (`60 / 60s`, env `TICKET_RATE_MAX_IP`) AND per-user (`20 / 60s`, env `TICKET_RATE_MAX_USER`), returning consistent HTTP `429` JSON with `Retry-After`.
- **Cryptographic single-use tickets:** `randomBytes(32).toString("base64url")` with `30 s` TTL, consumed atomically via `redis.getdel`.
- **Configurable WebSocket connection limits:**
  - `MAX_WS_PER_USER` (default `5`): prevents single-account socket flooding while allowing multiple legitimate tabs/reconnects (evicts dead/closing sockets cleanly without invalidating active games).
  - `MAX_WS_PER_IP` (default `100`): protects against single-IP connection floods while remaining compatible with shared NATs.
  - `MAX_WS_TOTAL` (default `2000`): protects container memory/FD ceiling with HTTP `503`.
  - `MAX_WATCHERS_PER_GAME` (default `500`): prevents spectator amplification.
  - Distributed WS upgrade attempt rate limiting per user/IP (`WS_UPGRADE_RATE_MAX_USER = 30/60s`, `WS_UPGRADE_RATE_MAX_IP = 120/60s`).

### 3.4 P1 — Authentication Latency Optimization

- **Single SQL `JOIN` in `authSession()`:** Replace 3 sequential queries (`findUserById` + `isSessionActive` + `findSession`) with one indexed `JOIN` (`repo.findUserWithSession(userId, sessionId)`).
- **Zero-DB WebSocket `upgrade` & `attach()`:** Embed verified `{ userId, sessionId, user }` inside the 30-second single-use Redis ticket. During `upgrade`, verify revocation via Redis (`K.sessionRevoked(sid)` — written synchronously on `logout`, `logout-all`, and password reset!). Pass `user` directly to `manager.connect(ws, user, sessionId)` to remove the duplicate `findUserById()` in `attach()`.
- **Database pool tuning:** Increase default `pg.Pool` `max` from `10` to `20` (configurable via `PG_POOL_MAX`).
- **Expected reduction:** **6 PostgreSQL queries per WS connection → 1 single indexed SQL `JOIN` (`-83%`)**, slashing live `POST /api/auth/ticket` p95 from `1,187 ms` to `~300–400 ms` and WS connect from `608 ms` to `~200 ms`.

### 3.5 P1/P2 — Dependency-Aware Health, Graceful Shutdown, Horizontal Readiness & Observability

- **Dependency-aware `/health` & `/api/health`:** Verifies Redis `PING`, PostgreSQL `SELECT 1` (cached 2 s), and `manager.isReady()` (not shutting down, instance registered). Returns HTTP `503` with structured dependency status if either Redis or PostgreSQL cannot accept/persist moves.
- **Graceful shutdown:** Marks `/health` `503` immediately, awaits all in-flight durable commits (`outbox`), persists active games, releases leases, and closes sockets cleanly with `1012 Server restarting`.
- **External Redis & Container Tier Configuration:** Update `backend1/Dockerfile` so it only starts local `redis-server` when `REDIS_URL` is unset (zero-code switch to managed external Redis!), and allow `CONTAINER_INSTANCE` (`basic` / `standard-1` / `standard-2`) and `REDIS_URL` in `worker/index.ts`.
- **Structured low-cardinality observability (`backend1/src/metrics.ts`, `GET /api/metrics`):** Tracks event-loop delay (`monitorEventLoopDelay`), CPU/RSS/heap, latency histograms (move validation, DB commit, Redis commit, delivery, auth ticket, WS upgrade), gauges (connections, active games, queue depth, DB pool, DLQ), and security/reliability counters.

---

## 4. Migration Risks & Rollback Strategy

| Risk | Mitigation |
| :--- | :--- |
| Adding `active_games` table in Neon PostgreSQL | Strictly additive `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT EXISTS` inside `migrate()`; touches zero existing `users`, `sessions`, or `games` rows. |
| Synchronous PostgreSQL commit on every move increasing latency under high load or WAN Neon | Reuse single JSON serialization, indexed PK `UPDATE`, `PG_POOL_MAX = 20`, and benchmark both local and live Neon p50/p95/p99 immediately. Provide `DURABLE_MOVES=0` emergency env flag to revert to Redis-only commits without a code rollback if Neon suffers a regional incident. |
| Stricter ticket/WS rate limits blocking legitimate users or automated tests | Generous defaults (`20` tickets/min/user, `60`/min/IP, `5` concurrent WS/user, `100` WS/IP), all configurable via environment variables (`TICKET_RATE_MAX_IP`, `MAX_WS_PER_USER`, `MAX_WS_PER_IP`). |
| Revoked session using a cached 30 s WS ticket | `logout`, `logout-all`, and `reset-password` all immediately write `K.sessionRevoked(sid)` (TTL = ticket TTL + margin) in Redis, checked on every WS upgrade before accepting. |

### Rollback Plan
1. **Application rollback:** `git revert <commit>` and push to `main` (GitHub Actions redeploys prior Worker + Container image in `~1m40s`, or `npx wrangler rollback` instantaneously reverts the Worker version).
2. **Database rollback:** Not required — `active_games` is additive and ignored by previous versions; if desired, `DROP TABLE IF EXISTS active_games;` removes it cleanly with zero impact on `users`, `sessions`, or `games`.
3. **Runtime feature toggle rollback:** Set `DURABLE_MOVES=0` or adjust `MAX_WS_PER_USER` / `TICKET_RATE_MAX_IP` via Worker vars without redeploying code.

---

## 5. Implementation Sequence

- **Phase B (P0):** `metrics.ts`, `config.ts`, `db.ts` (`active_games` durable persistence + single-JOIN `authSession` + pool config), `redis.ts` (pipelined presence/tick, `onReady` rehydration, DLQ, session revocation keys, distributed WS counters), `Game.ts` (versioned snapshots, rollback-safe validated move, `clientMoveId` idempotency, fast serialization), `GameManager.ts` (atomic durable move workflow, zero-`JSON.parse` outbound fan-out, local-first delivery, crash recovery from Postgres, WS limits).
- **Phase C (P0/P1):** `http.ts` & `index.ts` (ticket rate limiting, zero-DB WS ticket upgrade, dependency-aware `/health`, `/api/metrics`, graceful shutdown draining).
- **Phase D & E:** `backend1/Dockerfile` (external `REDIS_URL` support), `worker/index.ts` (optional `REDIS_URL` & `CONTAINER_INSTANCE` support, sharding documentation).
- **Phase F:** Unit tests, security negative tests, fault-injection crash tests (Redis crash, Container/Node crash + full active-game recovery from Postgres, Postgres outage rollback & recovery), full progressive scalability benchmarks (`50 → 1,000` on BOTH constrained `0.25 vCPU` container AND unconstrained host), live production deployment & safe smoke probe, and final deliverables.
