# Chess and Whatever (Gambit) — Production Performance, Scalability, Reliability & Security Audit

**Audit Date:** 2026-12-04  
**Auditor Role:** Independent Production Infrastructure & Reliability Audit  
**Audited Codebase:** Unmodified `main` (`0637a75`) — Zero application code changes made for benchmarking  
**Machine-Readable Results:** `reports/CHESS_AND_WHATEVER_BENCHMARK_RESULTS.json`  
**Ranked Bottlenecks:** `reports/CHESS_AND_WHATEVER_BOTTLENECKS.md`  
**Reproducible Scripts:** `benchmark/`

---

## 1. Executive Summary

This audit establishes the real, empirically measured performance, scalability, reliability, and security characteristics of **Chess and Whatever (Gambit)**. No target was assumed to pass; every number below was measured against unmodified application code across three clearly separated environments:

1. **Isolated Staging Stack (Unconstrained Host Node.js 24 + Docker Redis 7 + Docker PostgreSQL 17):** Establishes the software architecture's true per-node scalability, micro-latency breakdown, fault-tolerance behavior, state consistency, and security enforcement.
2. **Production-Equivalent Constrained Container (`backend1/Dockerfile`, Docker `--cpus=0.25 --memory=1g`, in-container Redis 7):** Reproduces the exact resource envelope of the deployed Cloudflare Container `basic` instance (`0.25 vCPU`, `1 GiB RAM`).
3. **Safe, Low-Volume Live Production Telemetry (`https://chessandwhatever.codealisha99.workers.dev`):** Measures real WAN HTTP/WebSocket latencies, Neon PostgreSQL auth overhead, and edge security headers without overloading or disrupting production.

### Key Verdict

- **Software Architecture Capacity (Unconstrained Node.js + External Redis 7):** Capable and clean. A single unmodified Node.js 24 instance handled **1,200 simultaneous authenticated WebSocket connections** and **600 concurrent active chess games** with **100% connection success, 0 errors, `70.67 ms` p95 move delivery, `19,678.8 msg/s` peak gameplay burst throughput, and `352.6 MB` RSS** (saturating 1 CPU core at `106.3%`).
- **Actual Deployed Production Capacity (Cloudflare Container `basic` — `0.25 vCPU`, `1 GiB RAM`, Co-Located Ephemeral Redis):** **Fails production-grade latency, durability, and HA targets.** Under `0.25 vCPU` CFS throttling, burst move delivery p95 degraded to **`1,612–2,008 ms`** even at 50–1,000 connections (`25.09%` = 100% of CPU quota saturated while RAM stayed at only `125 MB` / `12.2%`). Live WAN move delivery from South Asia measured **`300.55 ms` p95** (dominated by `188.48 ms` single-region WAN RTT), and `POST /api/auth/ticket` measured **`1,187.54 ms` p95** due to 3 sequential Neon DB queries.
- **Durability & Reliability:** With external Redis, `GameManager` recovered from a hard `SIGKILL` crash in **`459.2 ms`** with **0 lost moves**, and **50/50 (100%)** abruptly disconnected players reconnected with **100% state consistency**. However, because production runs Redis **inside the single container with `--save '' --appendonly no`**, any container crash, deployment, or 2-hour idle sleep **destroys 100% of active in-progress games**.
- **Chess Integrity & Security:** **100%** of accepted moves are validated server-side via `chess.js`, with **0 duplicate moves** under concurrent conflicting and 5× replayed move bursts, and **0 unauthorized game accesses**. However, two Medium-severity security gaps were proven: **`POST /api/auth/ticket` has no rate limit (`35/35` HTTP 200)** and **per-user concurrent WebSocket connections are uncapped (`15/15` open for one user)**.

---

## 2. Verified Production Architecture (Actual vs Expected)

Codebase inspection of `wrangler.jsonc`, `worker/index.ts`, `backend1/Dockerfile`, `backend1/src/*`, and `frontend/src/*` revealed three major deviations from the expected architecture:

| Component | Expected | Verified Actual Implementation | Matches? |
| :--- | :--- | :--- | :---: |
| **Frontend** | React + Vite on Vercel | React 19 + Vite 8 + TypeScript on Vercel (`https://gambit-mocha.vercel.app`) + also bundled in Cloudflare Workers Assets (`frontend/dist`) | **Yes** |
| **Edge API** | Cloudflare Workers + **Hono** | **Plain Cloudflare Workers + Durable Objects (`worker/index.ts`) — NO Hono framework.** Singleton DO `env.GAME.idFromName("main")` proxies `/api/*`, `/ws`, `/health` via `getTcpPort(8080).fetch()` | **Deviation** |
| **Game Server** | Cloudflare Containers + Node.js | Single Cloudflare Container `gambit-gameserver` (`instance: "basic"`, `0.25 vCPU`, `1 GiB RAM`, 2h inactivity timeout) running `node:24-alpine` (`backend1/src/index.ts`) + `ws` + `chess.js` | **Yes (single instance)** |
| **Real-Time** | WebSockets | Native `ws` `WebSocketServer` (`noServer: true`, `maxPayload: 8 KiB`), 25 s server ping/pong heartbeat, single-use Redis tickets (`30 s` TTL) | **Yes** |
| **Coordination / Messaging** | Redis 7 | **Redis 7 runs locally inside the same container** (`redis-server --save '' --appendonly no --daemonize yes` on `localhost:6379`) — **NOT an external clustered/persistent Redis** | **Major Deviation** |
| **Database** | Neon PostgreSQL | External Neon PostgreSQL via `pg.Pool({ max: 10, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 20_000 })` (`backend1/src/db.ts`) | **Yes** |

### Complete Verified Lifecycle of a Chess Move

1. **Client submission:** Frontend `OnlineContext.move()` applies an optimistic local update and sends `{"type":"move","gameId":"...","move":{"from":"e2","to":"e4"}}` over the authenticated WebSocket.
2. **Ingress & per-socket rate limiting:** Cloudflare Worker (`worker/index.ts`) proxies the WS frame to port `8080` in `gambit-gameserver`. `GameManager.connect()` (`backend1/src/GameManager.ts:75-85`) checks the per-socket token bucket (`RATE_PER_SEC = 12`, `RATE_STRIKES_TO_CLOSE = 20`), validates the JSON schema via `parseClientMessage()`, and serializes per-socket execution on a promise chain (`chain = chain.then(...)`).
3. **Authentication & authorization:** Socket identity (`userId`, `sessionId`) was bound once during HTTP `upgrade` (`backend1/src/index.ts:19-80`) using an atomic `redis.getdel(K.ticket(ticket))` + session verification. `GameManager.apply()` checks `if (!game.colorOf(uid)) return;` — non-participants cannot mutate any game.
4. **Routing & single-owner serialization:** `GameManager.route()` checks `this.owned.get(gid)`. If owned locally (always true in single-container production), it runs `apply()` directly; in multi-instance deployments, it forwards over Redis Pub/Sub `ch:instance:{owner}` or adopts orphaned games via `takeover()`.
5. **Server-side validation & clock update:** `Game.move()` (`backend1/src/Game.ts:244-292`) verifies game active status, player color, turn order, remaining clock time (`Date.now()`), and chess legality via `chess.js` (`this.chess.move(input)`). Illegal or out-of-turn moves return an error string without mutating state and trigger `move_rejected` with a full resync view. On legal moves, server clocks deduct think time, add `incrementMs`, append `PlayedMove`, update `fen`, and check checkmate/draw conditions.
6. **Redis snapshot commit & Pub/Sub fan-out:** `GameManager.deliver()` (`backend1/src/GameManager.ts:306-315`) executes `structuredClone(this.s)` and queues an ordered per-game `games.commit()` Redis `MULTI` transaction (`SET gambit:game:{gid}`, `ZADD gambit:live`, 2× `SET gambit:user:{uid}:game`, and 3× `PUBLISH` to `ch:user:{white}`, `ch:user:{black}`, `ch:watch:{gid}`).
7. **Opponent delivery:** The Redis `sub` client receives `ch:user:{opponent}` and invokes `sendRaw()` on every local WebSocket for that user (disconnecting slow consumers with `1013` if `bufferedAmount > 1 MiB`).
8. **Durable PostgreSQL persistence (game completion only):** Mid-game moves are **never** written to PostgreSQL. Only when a game terminates (`checkmate`, `resignation`, `timeout`, draw) does `onFinished()` invoke `retry()` (5 exponential attempts) around `repo.saveFinishedGame()`, which writes `games` (`ON CONFLICT (id) DO NOTHING`) and updates both players' Elo ratings inside a single ACID SQL transaction.

---

## 3. Benchmark Methodology & Infrastructure Configurations

All tests ran against **unmodified** application code (`0637a75`). High-scale and fault-injection workloads ran strictly against isolated Docker staging containers to protect production availability and real user data; live production received only low-volume, non-destructive probes.

| Environment | Hardware / Resource Spec | Redis | PostgreSQL | Scripts Executed |
| :--- | :--- | :--- | :--- | :--- |
| **Staging (Unconstrained Host)** | macOS arm64, 15 cores, 24 GB RAM, Node.js `v24.19.0` | Docker `redis:7-alpine` (`--save '' --appendonly no`, `16379`) | Docker `postgres:17-alpine` (`15432`) | `micro_latency.mjs`, `scalability_load.mjs` (50–1,200), `fault_tolerance.mjs`, `consistency_security.mjs` |
| **Staging (CF `basic`-Equivalent Container)** | Docker Desktop `29.7.2`, exact `backend1/Dockerfile`, **`--cpus=0.25 --memory=1g`** | Co-located Redis 7 inside container (`localhost:6379`) | Docker `postgres:17-alpine` (`host.docker.internal:15432`) | `scalability_load.mjs` (50–1,000) |
| **Live Production (Safe Probe)** | Cloudflare Worker + Container `gambit-gameserver` (`basic`, instance `...-e683f1`) | In-container Redis 7 (`--save '' --appendonly no`) | External Neon PostgreSQL | `production_probe.mjs` (20 HTTP samples, 25 pings, 1 live 16-ply game) |

*Note on user provisioning for high-scale tests:* To avoid tripping the `20 req/min` per-IP `/api/auth/guest` rate limit during 50–1,200 user stages, `scalability_load.mjs` pre-inserts real `users` and `sessions` rows in staging PostgreSQL and signs real HMAC tokens with the staging `AUTH_SECRET`, then every client authenticates through the live `POST /api/auth/ticket` → `WS /ws?ticket=...` → `queue` → real chess opening moves (`e4, e5, Nf3, Nc6, Bb5, a6, Ba4, Nf6`) → `resign` → DB persist flow. `/api/auth/guest` rate limiting (`429`) is verified independently in `consistency_security.mjs`.

---

## 4. Scalability Benchmarks

### 4A. Unconstrained Single-Node Staging (Node.js 24 + Redis 7 + Postgres 17)

| Stage (Conns / Games) | Conn Success | Active / Completed Games | Unexpected Drops | Error Rate | Conn p95 (ms) | Game Init p95 (ms) | Move Delivery p50 / p95 / p99 (ms) | Gameplay Throughput (msg/s) | Peak CPU% (1 core = 100%) | Peak Server RSS (MB) | Peak Redis Ops/s (Mem MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **50 / 25** | 50/50 (100%) | 25 / 25 | 0 | 0% | 39.61 | 12.80 | 3.27 / **5.09** / 7.75 | 14,835.6 | 13.2% | 127.5 | 2,559 (1.76) |
| **100 / 50** | 100/100 (100%) | 50 / 50 | 0 | 0% | 34.20 | 27.11 | 6.47 / **8.95** / 13.97 | 15,404.2 | 20.5% | 157.4 | 5,263 (1.83) |
| **250 / 125** | 250/250 (100%) | 125 / 125 | 0 | 0% | 35.54 | 46.30 | 14.46 / **20.99** / 21.01 | 17,255.1 | 75.3% | 251.4 | 12,836 (2.03) |
| **500 / 250** | 500/500 (100%) | 250 / 250 | 0 | 0% | 25.15 | 80.61 | 27.81 / **40.52** / 40.62 | 18,658.0 | 93.4% | 276.8 | 25,911 (2.56) |
| **1,000 / 500** | 1,000/1,000 (100%) | 500 / 500 | 0 | 0% | 23.32 | 162.83 | 56.73 / **76.39** / 76.55 | 18,874.0 | **107.0%** | 305.7 | 51,585 (3.48) |
| **1,200 / 600** | 1,200/1,200 (100%) | 600 / 600 | 0 | 0% | 22.64 | 190.51 | 64.57 / **70.67** / 96.38 | **19,678.8** | **106.3%** | 352.6 | **57,035** (4.45) |

### 4B. Production-Equivalent Cloudflare Container `basic` (`backend1/Dockerfile`, `0.25 vCPU`, `1 GiB RAM`, Co-Located Redis 7)

| Stage (Conns / Games) | Conn Success | Active / Completed Games | Unexpected Drops | Error Rate | Conn p95 (ms) | Game Init p95 (ms) | Move Delivery p50 / p95 / p99 (ms) | Gameplay Throughput (msg/s) | Peak Container CPU% (Max 25%) | Peak Combined RSS (MB / 1024 MB) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **50 / 25** | 50/50 (100%) | 25 / 25 | 0 | 0% | 1,999.49 | 197.91 | 177.03 / **1,612.27** / 1,612.52 | 146.4 | 1.18%* | 63.6 MB (6.2%) |
| **100 / 50** | 100/100 (100%) | 50 / 50 | 0 | 0% | 2,008.72 | 1,717.82 | 93.71 / **1,525.86** / 1,526.74 | 299.1 | 4.61%* | 81.7 MB (8.0%) |
| **250 / 125** | 250/250 (100%) | 125 / 125 | 0 | 0% | 1,874.93 | 1,900.99 | 104.01 / **1,637.84** / 1,638.28 | 713.6 | 1.79%* | 92.1 MB (9.0%) |
| **500 / 250** | 500/500 (100%) | 250 / 250 | 0 | 0% | 1,633.31 | 1,634.00 | 255.85 / **1,858.55** / 1,859.42 | 735.6 | 19.71% | 101.2 MB (9.9%) |
| **1,000 / 500** | 1,000/1,000 (100%) | 500 / 500 | 0 | 0% | 1,775.03 | 3,906.45 | 1,595.27 / **2,007.96** / 2,010.71 | **983.3** | **25.09% (100% cap)** | **125.0 MB (12.2%)** |

*\*`docker stats --no-stream` samples average CPU over ~1 s intervals; sub-second bursts hit CFS quota throttling (`25 ms / 100 ms`) between polls. Combined container RSS includes both Node.js and in-container Redis 7.*

### Scalability Takeaways
- **Memory footprint is tiny:** `~125 MB` combined (Node.js + Redis 7) at `1,000` connections and `500` active games (`~0.10–0.25 MB` per active connection), leaving `~88%` of the 1 GiB RAM unused.
- **CPU is the decisive scaling wall:** The application code easily sustains **1,200+ concurrent connections and 600 concurrent games under `100 ms` p95** on `1 vCPU`, peaking at **`19,679 msg/s`**. Under Cloudflare Container `basic`'s `0.25 vCPU` quota, burst latency explodes to **`1,612–2,008 ms` p95** and throughput caps at **`~983 msg/s`** (a **20× throughput reduction**).

---

## 5. Performance Benchmarks & Latency Decomposition

### 5A. Controlled Component Latency Breakdown (Staging — `benchmark/micro_latency.mjs`)

| Metric | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Avg (ms) | Max (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **Move validation (`Game.move()` / `chess.js`)** | 1,000 | 0.04 | **0.10** | 0.18 | 0.05 | 0.70 |
| **Redis 7 `PING`** | 1,000 | 0.18 | **0.28** | 0.45 | 0.20 | 4.05 |
| **Redis 7 `SET` (~2 KB game snapshot)** | 1,000 | 0.19 | **0.28** | 0.45 | 0.20 | 1.57 |
| **Redis 7 `GET` (~2 KB game snapshot)** | 1,000 | 0.19 | **0.28** | 0.45 | 0.21 | 1.20 |
| **Redis 7 `commit` `MULTI` (SET + ZADD + 2×SET + 3×PUBLISH)** | 1,000 | 0.22 | **0.36** | 0.52 | 0.24 | 0.97 |
| **PostgreSQL `findUserById`** | 300 | 0.23 | **0.33** | 0.62 | 0.25 | 1.70 |
| **PostgreSQL `isSessionActive`** | 300 | 0.23 | **0.40** | 0.56 | 0.25 | 0.72 |
| **PostgreSQL `saveFinishedGame` (ACID tx + Elo updates)** | 100 | 1.21 | **1.63** | 1.79 | 1.27 | 2.15 |
| **HTTP `POST /api/auth/ticket` (3 DB queries + Redis SET)** | 42 | 2.61 | **3.32** | 17.45 | 2.98 | 17.45 |
| **WebSocket connect (`upgrade` + `hello`)** | 42 | 1.28 | **2.77** | 3.59 | 1.48 | 3.59 |
| **WebSocket `ping -> pong` RTT (baseline transport)** | 50 | 0.64 | **1.24** | 1.73 | 0.69 | 1.73 |
| **Game initialization (`queue` → `game_state`)** | 10 | 9.88 | **20.80** | 20.80 | 11.28 | 20.80 |
| **Move sender echo ACK (`send` → sender `move`)** | 160 | 2.88 | **3.75** | 4.94 | 2.82 | 6.10 |
| **Move opponent delivery (`send` → opponent `move`)** | 160 | 2.91 | **3.63** | 5.05 | 2.81 | 6.01 |

### 5B. Live Production End-to-End Telemetry (`benchmark/production_probe.mjs`, Safe Low-Volume)

Measured from South Asia (`cf-ray: ...-MRS` / Cloudflare edge → singleton container `...-e683f1` → Neon PostgreSQL):

| Live Production Metric | Samples | p50 (ms) | p95 (ms) | p99 (ms) | Avg (ms) | Max (ms) |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| **`GET /api/health`** | 20 | 197.78 | **306.36** | 803.61 | 231.18 | 803.61 |
| **`GET /api/stats`** | 20 | 180.66 | **336.66** | 1,491.42 | 262.12 | 1,491.42 |
| **`POST /api/auth/guest`** | 2 | 497.55 | **654.36** | 654.36 | 575.95 | 654.36 |
| **`POST /api/auth/ticket` (3 sequential Neon queries)** | 8 | 1,000.26 | **1,187.54** | 1,187.54 | 990.41 | 1,187.54 |
| **WebSocket connect (`upgrade` + `hello`, 3 Neon queries)** | 8 | 535.40 | **608.05** | 608.05 | 549.58 | 608.05 |
| **WebSocket `ping -> pong` WAN RTT** | 25 | 188.48 | **409.52** | 411.45 | 204.88 | 411.45 |
| **Game initialization (`create_room` + `join_room`)** | 1 | 818.18 | **818.18** | 818.18 | 818.18 | 818.18 |
| **Move sender echo ACK (WAN)** | 16 | 202.80 | **300.51** | 300.51 | 204.85 | 300.51 |
| **Move opponent delivery (WAN)** | 16 | 202.69 | **300.55** | 300.55 | 203.01 | 300.55 |

### Latency Attribution (Client→Server vs Server Processing vs Server→Opponent)
- **Transport (Client → Server + Server → Opponent):** Half-RTT (`~94.2 ms` client→server) + half-RTT (`~94.2 ms` server→opponent) = **`~188.5 ms`** median WAN baseline (measured via `ping -> pong`).
- **Server Processing (Validation + Snapshot + In-Container Redis Pub/Sub):** `202.69 ms − 188.48 ms = ~14.2 ms` in production idle (`2.27 ms` on local staging: `0.04 ms` `chess.js` + `~2.23 ms` `structuredClone`/JSON/Redis `MULTI`+Pub/Sub).
- **Conclusion:** Server-side move processing is fast (`~3–14 ms` idle), but the `< 100 ms` end-to-end p95 target **FAILS** both under cross-continent WAN (`300.55 ms`) and under `0.25 vCPU` container burst load (`1,612–2,008 ms`).

---

## 6. Reliability & Fault-Tolerance Findings

All fault tests were executed against real Docker containers (`benchmark/fault_tolerance.mjs`):

| Failure Scenario | Observed Behavior | Measured Recovery Time | Accepted Moves Lost | State Consistency |
| :--- | :--- | :---: | :---: | :---: |
| **Redis Pause (`docker pause`)** | Move mutated in Node memory (`accepted`), NOT delivered during pause (`deliveredDuringOutage: false`), buffered by `ioredis` and flushed on unpause (`snapshotMovesAfterUnpause: 3`, ply 4 succeeded). | **46.2 ms** | 0 (within retry budget) | 100% after brief pause |
| **Redis Ephemeral Restart (`docker restart`, `--save '' --appendonly no`)** | `/health` returned HTTP `200` with `instances: 0` in `398.2 ms`, while room joins/matchmaking failed until next `tick()` repopulated `gambit:instances`. **100% of active game snapshots were wiped.** | **398.2 ms** (`/health`) / **2,458.7 ms** (functional; up to `5,000 ms` in prod) | **100% of live Redis snapshots wiped** | Wiped (ephemeral) |
| **Game Server Crash (`SIGKILL`) — External Redis** | Both sockets dropped immediately; after restart, both players reconnected, received identical 3-ply `game_state` (`d4, d5, c4`), and ply 4 (`e6`) triggered `takeover()` seamlessly. | **459.2 ms** | **0** (with external Redis) | **100%** (with external Redis) |
| **Game Server Crash — Production In-Container Redis** | Killing the production container destroys both Node.js and co-located ephemeral Redis simultaneously. | ~12–16 s cold boot | **100% of active in-progress games** | Lost until new game |
| **PostgreSQL Outage (`docker pause`)** | Active games **continued moving seamlessly** (`activeMoveWorkedDuringPgOutage: true`); new tickets/logins **blocked** (`newTicketWorkedDuringPgOutage: false`); game finished during outage was saved automatically after unpause via 5-attempt exponential `retry()`. | **45.9 ms** post-unpause persistence | **0** (within retry window) | **100%** (within retry window) |
| **Mass Network Drop (50 Clients / 25 Live Games)** | All 50 sockets terminated via `ws.terminate()` after 4 plies (`e4, e5, Nf3, Nc6`), then reconnected concurrently with fresh tickets. | **p50 = 17.10 ms, p95 = 42.99 ms, p99 = 43.48 ms** | **0** | **50/50 (100%)** exact resync |

### Crucial Distinction: Accepted vs Acknowledged vs Durably Persisted Moves
- **Accepted Move:** Mutated synchronously inside `Game.move()` in Node.js heap memory (`Game.ts:271`).
- **Acknowledged Move:** Published via Redis `MULTI` + Pub/Sub and received back by sender & opponent sockets (`GameManager.ts:312`).
- **Durably Persisted Move:** **Only exists after game completion** when `repo.saveFinishedGame()` commits to Neon PostgreSQL (`db.ts:317-346`). In-progress moves in production reside exclusively in **ephemeral in-container RAM** (Node heap + Redis with `--save '' --appendonly no`). Therefore, **the system does NOT currently guarantee zero data loss for accepted in-progress moves in production.**

---

## 7. State Consistency & Chess Integrity

Verified via automated negative and concurrency tests (`benchmark/consistency_security.mjs`):

| Consistency Test | Result | Measured Evidence |
| :--- | :---: | :--- |
| Server-side move validation | **PASS** | `100%` validated via `chess.js` in `Game.move()`; illegal pawn jump (`e7->e4`) rejected with `"Illegal move"` |
| Opponent piece manipulation | **PASS** | Black attempting to move White's `a2->a3` rejected (`"Illegal move"`) |
| Concurrent conflicting moves (2 sockets for White sending `e2->e4` & `d2->d4` simultaneously) | **PASS** | Exactly **1** accepted ply (`e4`), **0** board corruption |
| Replayed move messages (5× duplicate `e2->e4` submissions) | **PASS** | **0** duplicate moves; `12` total `move_rejected` frames returned |
| Final board FEN vs live SAN stream vs PostgreSQL `games` row | **PASS** | 6-ply game (`e4, e5, Nf3, Nc6, Bc4, Nf6`) replayed independently in `chess.js` matched PostgreSQL `moves` JSONB and `result: 0-1` 100% |
| Reconnected client authoritative state sync | **PASS** | 50/50 reconnected clients received exact 4-ply history and active clocks |

---

## 8. Security Audit

Verified via `benchmark/consistency_security.mjs` (staging) and `benchmark/production_probe.mjs` (live production):

| Security Control | Status | Evidence & Finding |
| :--- | :---: | :--- |
| **WebSocket authentication** | **PASS** | Unauthenticated WS upgrade rejected with HTTP `401` (both staging & prod). Single-use Redis ticket consumed atomically via `GETDEL`; replayed ticket rejected with `401`. |
| **JWT & session validation** | **PASS** | Forged JWT rejected with HTTP `401` and WS `401`. Revoked session after `/api/auth/logout` rejected with `401` on `/api/me` and `/api/auth/ticket`. |
| **Cross-game isolation & player auth** | **PASS** | Non-participant account submitting `move`, `resign`, `abort`, and `chat` against an active game caused **0 mutations** (`GameManager.apply` checks `game.colorOf(uid)`). |
| **Input & payload validation** | **PASS** | Malformed JSON returned `Malformed message` error without crashing; `16 KiB` payload (`> 8 KiB` `maxPayload`) disconnected client with WS close code `1009`. |
| **CORS enforcement** | **PASS** | Live production rejected `Origin: https://evil.example.com` preflight with HTTP `403` and omitted `Access-Control-Allow-Origin`. |
| **WebSocket message flood mitigation** | **PASS** | Burst of 60 pings returned only 12 `pong`s (`RATE_PER_SEC = 12`) and terminated socket with close code **`1008 Rate limit exceeded`** after 20 strikes. |
| **HTTP `/api/auth/guest` rate limiting** | **PASS** | 25 rapid requests yielded `20 × HTTP 200` and `5 × HTTP 429` (`AUTH_MAX_PER_WINDOW = 20 / 60s`). |
| **`POST /api/auth/ticket` rate limiting** | **FAIL (Medium Vuln)** | **35/35** rapid requests returned HTTP `200` (`0 × 429`). Each call runs 3 Postgres queries — DB pool exhaustion vector. |
| **Per-user concurrent WS cap** | **FAIL (Medium Vuln)** | **15/15** simultaneous WebSockets opened for 1 guest account with zero throttling — memory & Pub/Sub fan-out amplification vector. |

---

## 9. Infrastructure Utilization & Cost Analysis

### Actual Observed Current Baseline (Single Idle-to-Light Production Deployment)
- **Vercel (Hobby / Free):** \$0/month (static Vite bundle, ~100 KB gzipped main chunk; no Vercel API/WS proxy).
- **Cloudflare Workers Paid + Containers:** \$5/month base Workers Paid plan + container usage. At current low traffic (1 `basic` container active ~4–8 hrs/day, 0.25 vCPU, 1 GiB RAM), observed compute is within or near the Workers Paid included allowances (**~\$5–\$10/month actual**).
- **Neon PostgreSQL (Free / Launch):** \$0/month on Free tier (0.5 GB storage, 100 CU-hours/mo, scales to zero when idle).
- **Redis:** \$0/month external cost currently (runs inside the Cloudflare Container).
- **Estimated Current Observed Monthly Cost:** **~\$5–\$10/month**.

### Projected Monthly Infrastructure Costs by Concurrency Tier

**Explicit Assumptions (for transparent modeling):**
- Realistic steady-state chess gameplay rate: ~1 move per 5 seconds per active game (`0.2 moves/s/game`, i.e., `0.4` client+opponent WS frames/s/game + 1 ping/15 s/user ≈ `0.27 msg/s/user` steady state; bursts during Bullet/reconnects can spike 5×–10×).
- Each active game finishes in ~8 minutes (`7.5` games/hour per 2 concurrent users = `3.75` finished-game DB transactions/hour per concurrent user).
- Cloudflare Workers Paid: \$5/mo base + \$0.30/million requests; Cloudflare Containers / dedicated container compute (e.g., Fly.io / Railway / CF `standard-1`): ~\$15–\$30/mo per `1 vCPU / 1–2 GiB` always-on instance.
- Managed Redis 7 (persistent AOF / HA, e.g., Upstash / Redis Cloud): \$10–\$30/mo for 100–500 concurrent users; \$60–\$150/mo for 1,000–5,000 users (memory is tiny: `< 30 MB` even at 5,000 users; cost is driven by Redis ops/sec if Pub/Sub + heartbeat `tick()` aren't optimized!).
- Neon PostgreSQL: Scale/Pro plan (~\$19/mo at 0.25–1 CU for 100–500 users; \$69–\$150/mo with PgBouncer/pooled connections for 1,000–5,000 users once the 6-query-per-WS-connect bottleneck is fixed!).
- Vercel Pro (\$20/mo) assumed once commercial traffic exceeds Hobby terms.

| Scale Tier | Concurrent Users / Games | Compute Topology Required (For `< 100 ms` p95 & HA) | Est. Peak RAM / CPU | Est. Steady Redis Ops/s* | Est. Neon DB Queries/s** | Projected Monthly Cost (USD) |
| :--- | :---: | :--- | :---: | :---: | :---: | :---: |
| **100 Concurrent** | 100 / 50 | 1× `1 vCPU / 1 GiB` (or 2× for HA) + External Redis | ~160 MB / 0.1–0.2 vCPU | ~200–400 ops/s | ~2–5 qps | **~\$35 – \$65 / mo** |
| **500 Concurrent** | 500 / 250 | 2× `1 vCPU / 1 GiB` replicas + Managed Redis + Neon Launch | ~280 MB/node / 0.5–0.9 vCPU | ~1,200–2,500 ops/s | ~10–25 qps | **~\$85 – \$140 / mo** |
| **1,000 Concurrent** | 1,000 / 500 | 2–3× `1 vCPU / 2 GiB` replicas (regional) + HA Redis + Neon Scale | ~310 MB/node / 1.1–1.5 vCPU | ~2,500–5,000 ops/s | ~20–50 qps | **~\$160 – \$260 / mo** |
| **5,000 Concurrent** | 5,000 / 2,500 | 8–10× `1 vCPU / 2 GiB` regional replicas + Dedicated Redis (Cluster/Pro) + Neon Scale/Business (pooled) | ~350 MB/node / 6–8 vCPU | ~15,000–30,000 ops/s | ~100–250 qps | **~\$650 – \$1,100 / mo** |

*\*Assumes Bottleneck H3 (batched `tick()`) and M4 (local fan-out) are implemented. Without H3/M4, 5,000 concurrent users would saturate Redis with sequential heartbeats and unnecessary Pub/Sub traffic.*  
*\*\*Assumes Bottleneck H1 (1 DB query per WS connect instead of 6) is implemented. Without H1, a 5,000-user reconnect storm generates 30,000 Postgres queries and immediately exhausts `pg.Pool({ max: 10 })`.*

---

## 10. Recommended Prioritized Action Plan

1. **P0 — Externalize Redis 7 with Persistence & Upgrade Compute to ≥1 vCPU (`C1`, `C2`):** Move Redis out of `backend1/Dockerfile` to managed persistent Redis and upgrade compute from `0.25 vCPU` to `1 vCPU` (ideally 2× replicas for zero-downtime deploys). Unlocks the existing `GameManager` failover logic (`459 ms` recovery, `0` lost moves) and drops burst p95 latency from `~2,000 ms` to `< 80 ms`.
2. **P0 — Eliminate 5 of 6 PostgreSQL Queries on WebSocket Auth (`H1`):** Join user + session in `authSession()`, embed player metadata in the 30 s Redis WS ticket, and remove the duplicate `findUserById()` in `GameManager.attach()`. Cuts production `/api/auth/ticket` p95 from `1,188 ms` to `~350 ms`.
3. **P1 — Close Medium Security Gaps (`M1`, `M2`):** Add Redis rate limiting to `POST /api/auth/ticket` and cap simultaneous WebSocket connections per user (e.g., max 5).
4. **P1 — Batch `GameManager.tick()` & Rehydrate Presence on Redis Reconnect (`H3`, `M3`):** Pipeline heartbeats/renewals (1,500 round-trips → 3) and re-register `gambit:instances` immediately on `redis.on("ready")`.
5. **P2 — Localize Pub/Sub Fan-Out, Add Redis DLQ for Finished Games & Regional Routing (`M4`, `L2`, `H2`):** Deliver local player events without Redis Pub/Sub loopback, add a Redis dead-letter queue for finished-game Postgres writes, and deploy regional instances for sub-100 ms global WAN latency.

---

## 11. Final Evidence-Backed Scorecard

| Category | Metric | Target | Actual (Measured) | Status |
| :--- | :--- | :--- | :--- | :---: |
| **Scalability** | Concurrent connections | 1,000+ | **1,200/1,200 (100%)** on unconstrained Node.js; **1,000/1,000 (100%)** on `0.25 vCPU` CF-basic container (degraded `p95 = 2,008 ms`); not load-tested directly against live prod | **PARTIAL** |
| **Scalability** | Concurrent games | 500+ | **600/600** completed on unconstrained Node.js; **500/500** completed on `0.25 vCPU` CF-basic container (`p95 = 2,008 ms`); not load-tested directly against live prod | **PARTIAL** |
| **Scalability** | Messages/second | Measured | **19,678.8 msg/s** gameplay burst on unconstrained Node.js (`57,035` Redis ops/s); **983.3 msg/s** on `0.25 vCPU` CF-basic container | **PASS** |
| **Performance** | Message delivery p95 | Under 100ms | **3.63 ms** idle / **76.39 ms** at 1,000 conns (unconstrained staging); **1,612–2,008 ms** under burst on `0.25 vCPU` CF-basic container; **300.55 ms** live WAN (`~188.5 ms` WAN RTT + `~14 ms` server) | **FAIL** |
| **Performance** | Redis latency p95 | Measured | **0.28 ms** (`PING`/`SET`/`GET`), **0.36 ms** (`commit MULTI`), `n = 1,000` (Redis 7 staging) | **PASS** |
| **Reliability** | Availability | 99.9% | Not proven over multi-month SLA; single-container topology + `12–16 s` cold starts + deploy-time `container.destroy()` + ephemeral in-container Redis cannot sustain 99.9% zero-disruption availability | **FAIL** |
| **Reliability** | Recovery time | Measured | Redis pause: **46.2 ms**; Redis restart: **398.2 ms** `/health` (**2,458.7 ms** functional presence); Server `SIGKILL`: **459.2 ms** (external Redis); Postgres pause save: **45.9 ms** | **PASS** |
| **Reliability** | Lost accepted moves | 0 | **0** lost with external Redis on server `SIGKILL` & brief pauses; **100% of active in-progress game moves lost** on production container crash/deploy/sleep due to in-container ephemeral Redis | **FAIL** |
| **Reliability** | Duplicate accepted moves | 0 | **0** duplicates across concurrent conflicting moves and 5× replayed move bursts | **PASS** |
| **Reliability** | Reconnection success | Measured | **100% (50/50 clients across 25 active games)** with 100% state consistency (`p95 = 42.99 ms`) | **PASS** |
| **Security** | Unauthorized game access | 0 successful attempts | **0 successful attempts** (unauth WS `401`, forged JWT `401`, replayed ticket `401`, revoked session `401`, cross-game intruder blocked) | **PASS** |
| **Security** | Server-side move validation | 100% | **100%** server-validated via `chess.js` in `Game.move()` | **PASS** |
| **Security** | Rate limiting | Verified | `/api/auth/guest` (`20/min` → `429`) & WS flood (`12 msg/s` → `1008`) verified; **FAIL** on `POST /api/auth/ticket` (`35/35` unthrottled) and per-user concurrent WS cap (`15/15` uncapped) | **PARTIAL** |
