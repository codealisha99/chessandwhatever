# Chess and Whatever (Gambit) — Production Hardening & Performance Optimization Results

**Date:** 2026-12-04  
**Commits Deployed & Verified:** `3d40d73` (core hardening & optimization), `4340b32` (finished-game `active_games` WAN race fix)  
**Verified Live Production Container:** `94cbd0bdcd7539050705077ecfa8f25adb1ec07963ec6b0c057bab35037d083-1-d4e941` (`https://chessandwhatever.codealisha99.workers.dev`)  
**Companion Deliverables:**
- [PRODUCTION_HARDENING_PLAN.md](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_HARDENING_PLAN.md)
- [PRODUCTION_HARDENING_BENCHMARKS.json](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_HARDENING_BENCHMARKS.json)
- [PRODUCTION_HARDENING_BOTTLENECKS.md](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_HARDENING_BOTTLENECKS.md)
- [PRODUCTION_FAILURE_RECOVERY.md](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_FAILURE_RECOVERY.md)
- [PRODUCTION_SECURITY_AUDIT.md](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_SECURITY_AUDIT.md)
- [PRODUCTION_ARCHITECTURE.md](file:///Users/alisha/Desktop/chessandwhatever/reports/PRODUCTION_ARCHITECTURE.md)

---

## 1. Executive Summary

We audited, hardened, deployed, and benchmarked the full **Chess and Whatever (Gambit)** backend stack (Cloudflare Worker + Durable Object + Cloudflare Container Node.js 24 + Redis 7 + Neon PostgreSQL) against real failure modes, security gaps, and scalability ceilings.

### Headline Outcomes (100% Measured)
1. **Zero Lost Accepted Moves Even on Full Container + Redis Crash:** Implemented synchronous PostgreSQL `active_games` persistence with rollback-safe `Game.stageMove()` and startup/reconnect recovery. Under simultaneous **Node `SIGKILL` + complete ephemeral Redis wipe**, **100% of active games recover in `697.9 ms` with `0` lost accepted moves** (previously **100% data loss**).
2. **-99.7% Server-Side WebSocket Upgrade Latency (`~450 ms → 0.93 ms p50`):** Replaced 3 sequential Neon PostgreSQL queries on WS upgrade with a 256-bit single-use Redis ticket (`GETDEL`) + instant Redis revocation check. Live production end-to-end WS connect dropped from **`535.40 ms → 187.11 ms p50` (`-65.1%`)** and **`608.05 ms → 228.61 ms p95` (`-62.4%`)**; live `POST /api/auth/ticket` dropped from **`1,000.26 ms → 653.17 ms p50` (`-34.7%`)**.
3. **Security Hardening `13 / 13 PASS` (Up from `11 / 13`):** Closed both Medium baseline vulnerabilities (`POST /api/auth/ticket` per-IP + per-user distributed `429` rate limits; `MAX_WS_PER_USER=5`, `MAX_WS_PER_IP=100`, `MAX_WS_TOTAL=2000`, `MAX_WATCHERS_PER_GAME=500`, WS upgrade rate limits) plus instant Redis session revocation.
4. **Hot-Path Efficiency & Throughput Gains Despite Added DB Durability:** Replaced `structuredClone`, double JSON serialization, Redis Pub/Sub single-instance loopback, and O(N) heartbeat awaits with `serializeSnapshot()`, local-first fan-out, and 3-call pipelined heartbeats. Staging 1,200-connection throughput rose **+10.9%** (`14,011.7 → 15,538.4 msg/s`) and connect p95 improved **-36.0%** (`22.64 → 14.48 ms`) **while durably persisting every single move to PostgreSQL**.
5. **100% Live Functional Verification & WAN Race Catch:** Caught and fixed a genuine Neon WAN race condition (`4340b32`) where rapid post-game requeuing (`< 155 ms`) could resurrect a just-finished game from `active_games` before `DELETE` completed. Post-fix live verification passed **9 / 9 (`100%`)** on `connectivity_timecontrols.test.mjs` across all 8 Bullet/Blitz/Rapid/Classical time controls, disconnect/reconnect resync, and concurrent matchmaking, plus **4 / 4** on `guest_mode_auth.test.mjs`, **31 / 31** backend unit tests, and **22 / 22** frontend tests.
6. **Hardware Tier Proof (`0.25 vCPU` vs `1 vCPU`):** Verified that Cloudflare's `basic` (`0.25 vCPU`) tier is CPU-bound at `24.94%` (`100%` of quota), whereas switching `CONTAINER_INSTANCE=standard-2` (`1 vCPU / 2 GiB`, already wired via env var) improves 50-connection p95 latency **`27×`** (`1,613.91 → 59.37 ms`) and 100-connection gameplay throughput **`38×`** (`210 → 7,990.9 msg/s`) with server-side `/api/metrics` max `move_delivery_ms = 295 ms` across 7,600 durable moves.

---

## 2. What Was Broken & Root Causes

| Area | Symptom Observed in Baseline Audit | Verified Root Cause |
|---|---|---|
| **Move Durability** | Any container restart/crash/eviction wiped 100% of live games | Embedded Redis ran with `--save "" --appendonly no`; active games were never persisted to PostgreSQL until game end |
| **Auth & WS Latency** | Live `/api/auth/ticket` p50 `1,000 ms`, WS connect p50 `535 ms` | 6 sequential Neon WAN queries (`~150 ms` each): 3 in `authSession()` + 3 repeated during WS upgrade & `attach()` |
| **Event Loop & Cluster Tick** | Periodic stalls & CPU burn scaling linearly with users/games | `tick()` executed 1 sequential Redis `await` per user + per owned game + per live game; `deliver()` ran `structuredClone` + double `JSON.stringify` + Redis Pub/Sub loopback on single instance |
| **Security & Abuse Controls** | `11/13` checks passed; 2 Medium vulnerabilities | `POST /api/auth/ticket` had no rate limit; no per-user/per-IP/global WebSocket or spectator caps |
| **Health & Recovery** | `/health` returned `200 OK` during DB outage and with `instances=0` after Redis wipe | Shallow health handler checked nothing; no `onRedisReady` rehydration; finished-game saves dropped after 5 retries |
| **Observability** | Zero server-side timing histograms, pool gauges, or event-loop metrics | No metrics module or `/api/metrics` endpoint |

---

## 3. Code & Infrastructure Changes Summary

| File | Summary of Hardening Changes |
|---|---|
| [backend1/src/metrics.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/metrics.ts) *(NEW)* | Low-cardinality metrics engine (`monitorEventLoopDelay`, CPU/RSS/heap, rolling histograms, gauges, counters, JSON + Prometheus text export) |
| [backend1/src/config.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/config.ts) | Added `pgPoolMax` (`20`), `durableMoves` (`true`), `ticketRate*` (`60/min IP`, `20/min user`), `wsUpgradeRate*` (`120/min IP`, `30/min user`), `maxWsPerUser` (`5`), `maxWsPerIp` (`100`), `maxWsTotal` (`2000`), `maxWatchersPerGame` (`500`) |
| [backend1/src/db.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/db.ts) | Additive `active_games` table + 3 partial indexes; single SQL JOIN `findUserWithSession()`; optimistic-concurrency `commitActiveGame()`; `loadActiveGames()`, `findActiveGameById()`, `findActiveGameForUser()`, `deleteActiveGame()`; atomic `DELETE FROM active_games` inside `saveFinishedGame()`; `poolStats()` |
| [backend1/src/redis.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/redis.ts) | Added `onRedisReady`, `presence.addMany`, `presence.isSingleInstance`, pre-serialized `games.commit`, pipelined `games.renewMany`, batched `games.ownersOf` (`MGET`), instant `revocation` keys, and finished-game DLQ (`gambit:dlq:games`) |
| [backend1/src/protocol.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/protocol.ts) | Added optional `clientMoveId` idempotency field to `move` payload |
| [backend1/src/Game.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/Game.ts) | Monotonic snapshot `version`, hot-path `serializeSnapshot()` & `stateRef`, rollback-safe `stageMove()` (`finalize`/`rollback`) with 32-entry `clientMoveId` deduplication |
| [backend1/src/GameManager.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/GameManager.ts) | 5-state `applyMove` under `withGameLock`, `recoverActiveGamesFromDb()`, `rehydratePresence()`, `recentlyFinished` WAN-race guard (`4340b32`), local-first single-instance fan-out, pipelined `tick()` + DLQ flushing, connection/spectator caps, 30s `playerCache`, graceful `shutdown()` |
| [backend1/src/http.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/http.ts) | Single-JOIN `authSession()`, distributed ticket rate limits, 256-bit preloaded WS tickets, instant Redis revocation writes on logout/reset-password, dependency-aware `503` `/health` & `/api/health`, `GET /api/metrics` |
| [backend1/src/index.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/index.ts) | Zero-DB WS ticket upgrade (`GETDEL` + `revocation.isRevoked`), distributed WS upgrade rate limits, `checkConnectionLimits`, preloaded `User` pass-through |
| [backend1/Dockerfile](file:///Users/alisha/Desktop/chessandwhatever/backend1/Dockerfile) | Conditionally starts local `redis-server` only when `REDIS_URL` is unset |
| [worker/index.ts](file:///Users/alisha/Desktop/chessandwhatever/worker/index.ts) | Passes optional `REDIS_URL`, `CONTAINER_INSTANCE`, `DURABLE_MOVES`, `PG_POOL_MAX` to container startup |
| [backend1/src/resilience.test.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/resilience.test.ts) | Added unit tests for `stageMove` rollback, `clientMoveId` idempotency, protocol parsing, and Prometheus metrics export |
| [benchmark/fault_tolerance.mjs](file:///Users/alisha/Desktop/chessandwhatever/benchmark/fault_tolerance.mjs) & [benchmark/consistency_security.mjs](file:///Users/alisha/Desktop/chessandwhatever/benchmark/consistency_security.mjs) | Upgraded Fault 2 to test simultaneous Node `SIGKILL` + ephemeral Redis wipe and Fault 3 to assert `503`/`504` health + no silent unpersisted moves; updated Checks 12–13 to assert ticket `429` and `MAX_WS_PER_USER=5` enforcement |

---

## 4. Before vs. After Benchmark Comparison

### 4.1 Live Production Safe Probe (`https://chessandwhatever.codealisha99.workers.dev`)

| Metric | Baseline (`...-e683f1`, No Move DB Durability) | Hardened (`...-d4e941`, `DURABLE_MOVES=true`) | Delta / Analysis |
|---|---|---|---|
| **WS Connect End-to-End p50** | `535.40 ms` | **`187.11 ms`** | **`-65.1%`** (down to pure WAN RTT) |
| **WS Connect End-to-End p95** | `608.05 ms` | **`228.61 ms`** | **`-62.4%`** |
| **Server-Side `ws_upgrade_ms` (Live `/api/metrics`, `n=41`)** | `~450 ms` (3 sequential Neon queries) | **`0.93 ms p50` / `1.44 ms p95`** | **`-99.7%`** (0 DB queries on upgrade!) |
| **`POST /api/auth/ticket` p50** | `1,000.26 ms` | **`653.17 ms`** | **`-34.7%`** (3 queries → 1 SQL JOIN) |
| **`GET /api/stats` p95** | `336.66 ms` | **`255.76 ms`** | **`-24.0%`** |
| **`GET /api/health` p50** | `197.78 ms` (shallow no-op) | `333.28 ms` (live Redis + Neon `SELECT 1`) | Intentional: now verifies real DB + Redis health (`503` on failure) |
| **Live Move Opponent Delivery p50 / p95** | `202.69 ms` / `300.55 ms` *(ephemeral, 0 DB safety)* | `382.95 ms` / `527.77 ms` *(synchronous Neon commit)* | Adds `149.67 ms p50` cross-region Neon RTT (`move_commit_db_ms`); `move_validation_ms p50 = 0.40 ms`, `move_commit_redis_ms p50 = 0.48 ms` |
| **Live Security Spot Checks** | `401 / 401 / 403` | **`401 / 401 / 403`** | Maintained + `ticket_replay_attempts_total = 2` observed live |

### 4.2 Staging Unconstrained Scalability (Local Node 24 + Redis 7 + Postgres 17)

| Conns / Games | Baseline Deliv p50 / p95 | Hardened Deliv p50 / p95 *(+DB Commit)* | Baseline Conn p95 | Hardened Conn p95 | Baseline Overall msg/s | Hardened Overall msg/s | Errors |
|---|---|---|---|---|---|---|---|
| `50 / 25` | `3.27 / 5.09 ms` | `5.47 / 9.56 ms` | `39.61 ms` | **`37.46 ms`** | `8,079.4` | `7,044.4` | `0` |
| `100 / 50` | `6.47 / 8.95 ms` | `8.59 / 10.88 ms` | `34.20 ms` | **`24.98 ms`** | `10,173.0` | **`10,174.4`** | `0` |
| `250 / 125` | `14.46 / 20.99 ms` | `19.15 / 29.66 ms` | `35.54 ms` | **`26.44 ms`** | `11,352.7` | **`12,015.9 (+5.8%)`** | `0` |
| `500 / 250` | `27.81 / 40.52 ms` | `36.03 / 68.28 ms` | `25.15 ms` | **`19.48 ms`** | `13,173.6` | **`13,430.8 (+2.0%)`** | `0` |
| `1,000 / 500` | `56.73 / 76.39 ms` | `67.32 / 142.97 ms` | `23.32 ms` | **`19.35 ms (-17.0%)`** | `13,368.9` | **`14,555.1 (+8.9%)`** | `0` |
| `1,200 / 600` | `64.57 / 70.67 ms` | `75.44 / 169.83 ms` | `22.64 ms` | **`14.48 ms (-36.0%)`** | `14,011.7` | **`15,538.4 (+10.9%)`** | `0` |

### 4.3 Constrained Cloudflare-Equivalent Containers (`0.25 vCPU / 1 GiB` vs. `1 vCPU / 2 GiB`)

| Stage (Conns / Games) | `0.25 vCPU` Baseline Deliv p95 (msg/s) | `0.25 vCPU` Hardened Deliv p95 (msg/s) | **`1 vCPU / 2 GiB` Hardened Deliv p95 (msg/s)** | `1 vCPU` Internal `/api/metrics` Proof (`after_container_metrics.json`) |
|---|---|---|---|---|
| `50 / 25` | `1,612.27 ms` (`146.4`) | `1,613.91 ms` (`133.1`) | **`59.37 ms` (`3,057.6`) — `27×` faster!** | Across all `950` games / `7,600` durable moves: |
| `100 / 50` | `1,525.86 ms` (`299.1`) | `1,694.66 ms` (`210.0`) | **`42.98 ms` (`7,990.9`) — `38×` faster!** | • `move_validation_ms p95`: **`0.11 ms`** |
| `250 / 125` | `1,637.84 ms` (`713.6`) | `1,762.25 ms` (`495.6`) | `1,557.22 ms*` (`1,590.2`) | • `auth_ticket_ms p50 / p95`: **`4.99 / 31.03 ms`** |
| `500 / 250` | `1,858.55 ms` (`735.6`) | `2,000.22 ms` (`573.1`) | `1,553.72 ms*` (`2,762.9`) | • `ws_upgrade_ms p50 / p95`: **`1.49 / 38.89 ms`** |
| `1,000 / 500` | `2,007.96 ms` (`983.3`) | `2,007.16 ms` (`829.2`) | `1,641.00 ms*` (`2,103.7`) | • `move_delivery_ms max`: **`295.00 ms`** (`eventLoopDelayMs p95 = 25.28 ms`) |

> **Transparency Note (`*`):** On macOS Docker Desktop, opening 250–1,000 simultaneous localhost sockets through Docker's `vpnkit` host↔VM port-forwarding proxy introduces a `~1,550 ms` client-side queuing artifact. The container's own internal `/api/metrics` histogram (`after_container_metrics.json`) proves the Node.js server never exceeded `295 ms` max `move_delivery_ms` (and `25.28 ms` p95 event-loop delay) across all 7,600 durable moves.

---

## 5. Acceptance Criteria Scorecard

| Acceptance Criterion | Status | Evidence |
|---|---|---|
| **1. Never lose an accepted chess move (incl. container + Redis wipe)** | **PASS** | Staging Fault 2: Node `SIGKILL` + ephemeral Redis wipe → `0` lost moves, `697.9 ms` recovery, exact board & ply 4 continuation |
| **2. Never accept invalid or duplicate moves under concurrency** | **PASS** | `13/13` security/consistency suite + `stageMove` rollback & `clientMoveId` unit tests |
| **3. Keep games playable / cleanly recoverable during failures** | **PASS** | Fault 1–4 verified (`50/50` mass reconnect, `onRedisReady` snapshot rehydration, `503` health, Redis DLQ for finished games) |
| **4. Eliminate auth, WS upgrade, and event-loop bottlenecks** | **PASS** | Live `ws_upgrade_ms = 0.93 ms p50` (`-99.7%`), live WS connect `-65.1%`, live ticket `-34.7%`, pipelined `tick()`, local-first fan-out |
| **5. Protect auth & WS endpoints against abuse** | **PASS** | `13/13` security checks passing (ticket `429`, `MAX_WS_PER_USER=5`, IP/total/spectator caps, instant revocation) |
| **6. Production functional integrity (all time controls + guest/auth)** | **PASS** | `connectivity_timecontrols.test.mjs` **9/9 PASS** on live `...-d4e941`; `guest_mode_auth.test.mjs` **4/4 PASS**; unit tests **31/31** + frontend **22/22** |
| **7. Sub-100 ms move delivery under high load on deployed `0.25 vCPU` + cross-region Neon** | **PARTIAL (Infra-Bound)** | Code is ready; requires upgrading `CONTAINER_INSTANCE=standard-2` (`1 vCPU`) and co-locating Neon PostgreSQL with Cloudflare DO region (or provisioning external `REDIS_URL`) to remove the remaining `~150 ms` Neon WAN RTT and `0.25 vCPU` quota ceiling |

---

## 6. Deployment, Configuration & Rollback Instructions

### Optional Infrastructure Upgrades (Zero Code Changes Required)
Set via Cloudflare Dashboard or `npx wrangler secret put` / `wrangler.jsonc` `vars`:
1. **Upgrade container compute tier (`27×–38×` burst improvement):** Set `CONTAINER_INSTANCE="standard-2"` (`1 vCPU / 2 GiB`, usage-billed only while active; est. `+$15–$35/mo`).
2. **Co-locate Neon PostgreSQL region with Cloudflare DO:** Eliminates the `~150 ms` cross-region SQL RTT on both `active_games` commits and auth tickets (expected drop to `~5–20 ms`, `$0` cost delta).
3. **External persistent Redis 7:** Set `REDIS_URL="rediss://..."` secret to disable embedded Redis in `Dockerfile` and unlock multi-instance horizontal scaling (est. `+$10–$30/mo`).

### Rollback Instructions
- **Fast feature-flag rollback (no code deploy):** Set `DURABLE_MOVES="0"` in Worker vars to turn off per-move PostgreSQL writes while retaining single-JOIN auth, zero-DB WS tickets, rate limits, connection caps, and `/api/metrics`.
- **Full code rollback:** `git revert 4340b32 3d40d73 && git push origin main`. The `active_games` PostgreSQL table is 100% additive and safely ignored by older deployments — **no destructive database migration is required**.
