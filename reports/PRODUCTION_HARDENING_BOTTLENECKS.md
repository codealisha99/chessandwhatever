# Chess and Whatever (Gambit) — Post-Hardening Bottleneck Register

**Date:** 2026-12-04  
**Verified Commits:** `3d40d73`, `4340b32`  
**Evidence Sources:** Local staging unconstrained (`after_scale_host.json`), constrained `0.25 vCPU / 1 GiB` (`after_scale_cf_basic.json`), constrained `1 vCPU / 2 GiB` (`after_scale_cf_std2.json`, `after_container_metrics.json`), live production probe (`after_prod_probe.json`), live server `/api/metrics` (`after_prod_metrics.json`).

---

## 1. Baseline Bottlenecks — Resolution Status

Every critical and high-severity software bottleneck discovered in the baseline audit (`reports/CHESS_AND_WHATEVER_BOTTLENECKS.md`) has been resolved and verified:

| ID | Baseline Bottleneck | Root Cause | Fix Implemented | Verified Result | Status |
|---|---|---|---|---|---|
| **B1** | **100% active game loss on container crash/eviction** | Redis 7 ran inside the container with `--save "" --appendonly no`; active games existed only in Node RAM + ephemeral Redis | Additive PostgreSQL `active_games` table, `stageMove()` + `commitDurableSnapshot()` before ACK, startup `recoverActiveGamesFromDb()`, on-demand reconnect fallback | Full Node `SIGKILL` + simultaneous Redis wipe recovers in **`697.9 ms`** with **`0` lost moves** (`after_fault.json`) | **RESOLVED** |
| **B2** | **6 sequential Neon WAN DB queries on Connect (3 in `/api/auth/ticket`, 3 in WS upgrade)** | `authSession()` called `isSessionActive` + `touchSession` + `findUserById` sequentially, then WS upgrade repeated `isSessionActive` + `findUserById` + `attach()` `findUserById` | Single indexed SQL JOIN `repo.findUserWithSession()` (with throttled async `touchSession`); cryptographic WS ticket embeds `{ userId, sessionId, user, issuedAt }` + Redis `GETDEL` + `revocation.isRevoked()` (0 DB queries on upgrade) | Live `ws_upgrade_ms` dropped from **~450 ms → `1.21 ms p50 / 2.30 ms p95`** (`-99.7%` server-side); end-to-end live WS connect dropped `535.40 ms → 209.37 ms p50` (`-60.9%`); live `/api/auth/ticket` dropped `1,000.26 ms → 679.52 ms p50` (`-32.1%`) | **RESOLVED** |
| **B3** | **O(N_users + N_games) sequential Redis awaits in `tick()`** | Heartbeat loop ran 1 `SADD` per user + 1 `renew` per game + 1 `GET` per live game sequentially every 5s (`1,500+` awaits at 1,000 users) | Batched `presence.addMany(...)`, pipelined `games.renewMany(...)`, and single `MGET` `games.ownersOf(...)` (3 Redis round-trips regardless of concurrency) | Eliminated periodic heartbeat stalls; `eventLoopDelayMs p95 = 25.28 ms` across 1,000 concurrent connections (`after_container_metrics.json`) | **RESOLVED** |
| **B4** | **Hot-path `structuredClone`, double `JSON.stringify`, and Redis Pub/Sub loopback** | `deliver()` called `game.snapshot()` (`structuredClone`), serialized snapshot twice, and published to Redis Pub/Sub only for the same single container to receive, `JSON.parse`, and write back to sockets | `Game.serializeSnapshot()`, `stateRef`, local-first direct socket fan-out on single-instance deployments (`presence.isSingleInstance()`), fast zero-`JSON.parse` user forwarding | Staging 1,200-connection overall throughput improved **+10.9%** (`14,011.7 → 15,538.4 msg/s`) and connection p95 improved **-36.0%** (`22.64 → 14.48 ms`) **even while adding synchronous PostgreSQL durability to every move** | **RESOLVED** |
| **B5** | **Un-rate-limited `/api/auth/ticket` & unbounded WS/user** | No rate limiter on ticket endpoint; no per-user/IP/total socket caps | Distributed `ticket-ip` (`60/min`) + `ticket-user` (`20/min`), WS upgrade limiters, `MAX_WS_PER_USER=5`, `MAX_WS_PER_IP=100`, `MAX_WS_TOTAL=2000`, `MAX_WATCHERS_PER_GAME=500` | Security suite improved from `11/13` to **`13/13 PASS`** (`after_security.json`) | **RESOLVED** |
| **B6** | **False-positive `/health` & silent `instances=0` after Redis wipe** | `/health` returned `200` unconditionally; `rehydratePresence` did not exist | Dependency-aware `/health` & `/api/health` checking `ready && redis.ping() && repo.ping() && instances >= 1` (`503` when degraded) + `onRedisReady` rehydration of presence + active snapshots | Verified `503`/`504` during PG/Redis outage and automatic Redis snapshot restoration (`redisSnapshotPreservedAfterEphemeralRestart: true`) | **RESOLVED** |
| **B7** | **Finished-game resurrection on Neon WAN lag** | Caught during live production functional testing: `game_over` delivered locally at `0 ms` while `DELETE FROM active_games` took `~155 ms` on Neon WAN, causing immediate requeue to resurrect the finished game from DB fallback | `recentlyFinished` guard + `owned` status & Redis snapshot check before trusting `active_games` fallback (`4340b32`) | Eliminated stale `active_games` resurrection across rapid Bullet/Blitz/Rapid/Classical requeues | **RESOLVED** |

---

## 2. Remaining Production Bottlenecks (Ranked by Impact)

After eliminating the application-layer bottlenecks above, live production profiling (`after_prod_metrics.json`) and constrained container benchmarks (`after_scale_cf_basic.json` vs `after_scale_cf_std2.json`) expose **three remaining infrastructure/topology bottlenecks** — all configurable without code changes:

### R1 — Severity: HIGH — Cloudflare `basic` Container CPU Ceiling (`0.25 vCPU`)
- **Evidence:**
  - Under `0.25 vCPU / 1 GiB` (`after_scale_cf_basic.json`), Node + embedded Redis saturate **100% of the `0.25 vCPU` quota** (`cpuMax = 24.94%` of 1 core), keeping 50–1,000 connection burst delivery at `p95 = 1,613–2,007 ms` (`133–829 msg/s`).
  - Simply increasing the container tier to **`1 vCPU / 2 GiB`** (`standard-2`, `after_scale_cf_std2.json`) cuts 50-connection p95 delivery from **`1,613.91 ms → 59.37 ms` (`27×` faster)** and boosts 100-connection gameplay throughput from **`210.0 → 7,990.9 msg/s` (`38×` higher)**!
  - Internal `/api/metrics` on `1 vCPU / 2 GiB` (`after_container_metrics.json`) proves that across 950 games and 7,600 durable moves, server-side `move_validation_ms p95 = 0.11 ms`, `auth_ticket_ms p95 = 31.03 ms`, `ws_upgrade_ms p95 = 38.89 ms`, `move_delivery_ms max = 295 ms`, and `eventLoopDelayMs p95 = 25.28 ms` (the `~1.55s` client-side spike at 250–1,000 conns in `after_scale_cf_std2.json` is macOS Docker Desktop `vpnkit` localhost port-forwarding queuing, NOT server CPU saturation).
- **Mitigation (already wired in `worker/index.ts`):** Set Cloudflare Worker variable `CONTAINER_INSTANCE="standard-2"` (1 vCPU / 2 GiB) or `"standard-1"` (0.5 vCPU / 4 GiB) when scaling beyond ~15–20 concurrent games.

### R2 — Severity: HIGH (Latency Trade-Off) — Cross-Region Container ↔ Neon PostgreSQL WAN RTT (`~154 ms` per SQL Round-Trip)
- **Evidence (from live production `/api/metrics`, `after_prod_metrics.json`):**
  - `pg_query_ms`: `p50 = 154.71 ms`, `p95 = 156.70 ms` (72 queries).
  - `move_commit_db_ms`: `p50 = 152.26 ms`, `p95 = 155.00 ms` (17 commits).
  - `move_validation_ms`: `p50 = 0.80 ms`, `p95 = 3.69 ms`.
  - `move_commit_redis_ms`: `p50 = 0.57 ms`, `p95 = 1.94 ms`.
  - Total live server-side `move_delivery_ms` = `153.65 ms p50` (`156.30 ms p95`) — **99.0% of server-side move latency is pure cross-region WAN RTT between the Cloudflare Container and Neon PostgreSQL!**
  - Combined with client↔Cloudflare WAN RTT (`~202 ms` from India test host), live `moveOpponentDeliveryMs` is `314.64 ms p50 / 402.01 ms p95` (vs `202.69 ms p50` pre-hardening when moves had zero DB durability).
- **Mitigation Options:**
  1. **Best fix (keeps 0-lost-moves durability):** Co-locate Neon PostgreSQL in the exact same cloud region as the Cloudflare Container (`us-east-1` / `eu-central-1` / `ap-southeast-1`) using Cloudflare DO `locationHint` matching Neon's region — expected to drop `pg_query_ms` from `~154 ms` to `~5–20 ms` (`~10×` faster durable moves & tickets).
  2. **Managed external Redis (`REDIS_URL`) + async DB checkpointing (optional):** Once Redis is moved outside the container to a persistent managed Redis (Upstash/Redis Cloud with AOF), `DURABLE_MOVES=0` can be toggled safely via Worker env var so moves commit durably to external AOF Redis in `~5 ms` while finished games persist to Neon Postgres.

### R3 — Severity: MEDIUM (Scale Ceiling) — Singleton Durable Object + Embedded Local Redis
- **Evidence:** `worker/index.ts` routes all `/api/*` and `/ws` traffic to `env.GAME.idFromName("main")`, and `backend1/Dockerfile` starts embedded `redis-server` whenever `REDIS_URL` is unset.
- **Ceiling:** Single container vertical limit (~500–600 concurrent games / ~1,000–1,200 concurrent WebSockets on `1 vCPU / 2 GiB`; ~25–50 concurrent games under `p95 < 100 ms` on `0.25 vCPU`).
- **Mitigation (already code-ready):** Set `REDIS_URL` to a managed Redis 7 endpoint so `Dockerfile` skips local Redis and multiple containers/DO shards share presence, matchmaking, rooms, revocation, and game leases seamlessly via `GameManager`'s existing distributed routing (`CH.instance(owner)` + `games.claim/renewMany/steal`). See `reports/PRODUCTION_ARCHITECTURE.md` Section 5.
