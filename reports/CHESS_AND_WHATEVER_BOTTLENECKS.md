# Chess and Whatever (Gambit) — Ranked Infrastructure, Performance & Security Bottlenecks

**Audit Date:** 2026-12-04  
**Baseline Dataset:** `reports/CHESS_AND_WHATEVER_BENCHMARK_RESULTS.json`  
**Audited Codebase:** Unmodified `main` (`0637a75`) — `worker/index.ts`, `backend1/src/*`, `backend1/Dockerfile`, `wrangler.jsonc`

Bottlenecks are ranked strictly by measurable production impact across durability, latency, scalability, and security.

---

## Critical Bottlenecks

### C1. Singleton Cloudflare Container with Co-Located Ephemeral Redis (`--save '' --appendonly no`)

- **Location:** `worker/index.ts:231` (`env.GAME.idFromName("main")`), `wrangler.jsonc:15-36`, `backend1/Dockerfile:14`
- **Root Cause:** All production HTTP and WebSocket traffic funnels into a single Durable Object (`idFromName("main")`) backed by a single Cloudflare Container (`gambit-gameserver`, `instance: "basic"`). Inside `backend1/Dockerfile`, Redis 7 is launched in-container with `--save '' --appendonly no` (no RDB, no AOF, no replication). Although `backend1/src/GameManager.ts` already implements multi-instance Redis leases and automatic game failover (`takeover()`), production cannot use it because Redis dies whenever the container dies.
- **Evidence:**
  - Fault Test 1 (`restartWipeTest`): Restarting the ephemeral Redis container resulted in `redisSnapshotPreservedAfterEphemeralRestart: false` — **100% of active game snapshots, queues, and WebSocket tickets were lost**.
  - Fault Test 2 (`gameServerFailure`): With external Redis, a `SIGKILL` crash recovered in `459.2 ms` with **0 lost moves** (`d4, d5, c4` preserved and ply 4 `e6` played seamlessly). In production, the exact same crash kills co-located Redis simultaneously and loses 100% of active games.
  - Every `wrangler deploy` that updates `backend1/Dockerfile` executes `container.destroy()` (`worker/index.ts:152`), terminating all live games.
- **Impact:** Hard single point of failure; impossible to achieve 99.9% zero-disruption availability or zero-data-loss guarantees across deploys, container evictions, or 2-hour inactivity sleeps; prevents horizontal scaling beyond 1 instance.
- **Recommended Fix:** Provision an external managed Redis 7 instance with persistence (AOF `appendonly yes` or managed HA Redis such as Upstash Redis / Redis Cloud / ElastiCache) and deploy ≥2 stateless game server replicas behind a WebSocket-capable load balancer (or sharded regional containers).
- **Expected Measurable Improvement:** Reduces lost active-game moves on backend crash/deploy from **100% to 0%** (already verified at `459.2 ms` recovery in Fault Test 2) and unlocks linear horizontal scaling (`2×`–`10×` capacity).

### C2. Severe CPU Throttling Under Cloudflare Container `basic` Tier (`0.25 vCPU` Shared by Node.js + Redis 7)

- **Location:** `worker/index.ts:162` (`instance: "basic"`), `backend1/Dockerfile:14`
- **Root Cause:** Cloudflare Container `basic` allocates `0.25 vCPU` and `1 GiB RAM`. Both the single-threaded Node.js event loop (`chess.js`, JSON serialization, WebSocket framing, `structuredClone`) and `redis-server` compete for the same `25 ms / 100 ms` CFS CPU slice.
- **Evidence:**
  - Unconstrained staging Node.js (1 full host core): `1,000` concurrent connections (`500` games) achieved move delivery **`p50 = 56.73 ms`, `p95 = 76.39 ms`**, `18,874 msg/s` gameplay burst, `107%` CPU (1 core saturated), `305.7 MB` RSS.
  - Production-equivalent Docker container (`backend1/Dockerfile`, `--cpus=0.25 --memory=1g`):
    - At `50` connections (`25` games): move delivery **`p95 = 1,612.27 ms`** (`146.4 msg/s`, `63.6 MB` RSS).
    - At `500` connections (`250` games): move delivery **`p95 = 1,858.55 ms`** (`735.6 msg/s`, `101.2 MB` RSS, `19.71%` CPU).
    - At `1,000` connections (`500` games): move delivery **`p50 = 1,595.27 ms`, `p95 = 2,007.96 ms`** (`983.3 msg/s`, `125.0 MB` RSS, **`25.09%` CPU = 100% of `0.25 vCPU` quota saturated**).
  - Memory peaked at only `125.0 MB` (`12.2%` of `1 GiB`), proving the container is **strictly CPU-bound, not memory-bound**.
- **Impact:** Under bursty Bullet/Blitz play or matchmaking waves, a `0.25 vCPU` container violates the `< 100 ms` p95 move delivery target by **16×–20×** despite having 87% free RAM.
- **Recommended Fix:** Upgrade compute to at least `1 vCPU` (Cloudflare Container `standard-1` or dedicated `1–2 vCPU` Fly.io/Railway/ECS replicas) and externalize Redis so Node.js does not share CPU slices with `redis-server`.
- **Expected Measurable Improvement:** Reduces burst move delivery p95 at 500–1,000 connections from **`1,859–2,008 ms` down to `< 80 ms`** and raises sustained throughput from `~983 msg/s` to **`18,000+ msg/s` per instance**.

### C3. Asynchronous Unacknowledged Move Mutation During Redis Outage (`Accepted ≠ Acknowledged ≠ Persisted`)

- **Location:** `backend1/src/Game.ts:271-283`, `backend1/src/GameManager.ts:306-315`
- **Root Cause:** `Game.move()` mutates `this.chess` and `this.s.moves` synchronously in memory before `deliver()` runs `games.commit()` asynchronously via `this.outbox`. `deliver()` catches and logs Redis commit errors (`.catch((err) => log.error(...))`) without rolling back in-memory state or notifying the sender that persistence failed.
- **Evidence:**
  - Fault Test 1 (`pauseTest`): During a Redis pause, `ply 3 (Nf3)` was mutated in memory (`accepted`), never delivered during the outage (`deliveredDuringOutage: false`), and queued in `ioredis` until unpause (`46.2 ms`). If the Node process crashes or `maxRetriesPerRequest: 3` expires during a Redis outage, the move is accepted in memory (or acknowledged later) but **permanently lost** from Redis and Postgres.
- **Impact:** Creates a silent split-brain window between in-memory game state, client UI state, and Redis snapshots whenever Redis experiences transient failures longer than `maxRetriesPerRequest`.
- **Recommended Fix:** Add explicit move-commit error handling: either await Redis snapshot durability before broadcasting/confirming, or emit a `move_rejected` / state rollback and halt timers if `games.commit()` fails after retries.
- **Expected Measurable Improvement:** Eliminates silent divergence between accepted and persisted moves under Redis outages.

---

## High Bottlenecks

### H1. 6 Sequential PostgreSQL Queries Per WebSocket Connection Against a 10-Connection Pool

- **Location:** `backend1/src/http.ts:76-97, 159-170`, `backend1/src/index.ts:52-66`, `backend1/src/GameManager.ts:123, 426-434`, `backend1/src/db.ts:78-84`
- **Root Cause:** Opening one WebSocket connection executes **6 PostgreSQL round-trips** (mostly sequential) across a `pg.Pool({ max: 10 })` connected over WAN to Neon PostgreSQL:
  1. `POST /api/auth/ticket` → `authSession()` runs `findUserById()` → `isSessionActive()` → `findSession()` (**3 sequential DB queries**).
  2. `WS /ws` upgrade → `isSessionActive()` → `findUserById()` (**2 more sequential DB queries**).
  3. `GameManager.attach()` → `findUserById()` (**1 redundant 6th DB query** — `index.ts:61` already fetched the exact same `User` object 10 lines earlier and discarded it!).
  4. `GameManager.startGame()` → 2 more `findUserById()` queries per game started.
- **Evidence:**
  - Live Production Safe Probe (`production_probe.mjs`): `POST /api/auth/ticket` took **`p50 = 1,000.26 ms`, `p95 = 1,187.54 ms`** (compared to `/api/health` at `p50 = 197.78 ms` — `~800 ms` spent purely in 3 sequential Neon WAN round-trips!).
  - Live Production `WS connect`: **`p50 = 535.40 ms`, `p95 = 608.05 ms`** (`~340 ms` spent in redundant Neon DB queries inside `upgrade`).
  - Under a 500-player reconnection storm, `500 × 6 = 3,000` Postgres queries bottleneck behind `pool.max = 10`.
- **Impact:** Adds `~1.1–1.5 s` to every user login/reconnect in production and creates a severe connection-storm bottleneck on Neon.
- **Recommended Fix:**
  1. Combine `findUserById` + `findSession` + `isSessionActive` into a single SQL `JOIN` query in `authSession()`.
  2. Store `{ userId, username, rating, games, sessionId }` directly inside the short-lived (`30 s`) Redis WS ticket payload so `WS /ws` upgrade and `attach()` need **0 PostgreSQL queries** (only checking `redis.get(K.sessionRevoked(sid))`).
  3. Pass the already-loaded `User` object from `upgrade` to `manager.connect()`, and cache `PlayerInfo` in Redis with short TTL (30–60 s, invalidated on game finish).
- **Expected Measurable Improvement:** Reduces `POST /api/auth/ticket` p95 from **`~1,188 ms` to `~350 ms`** (`-70%`), reduces `WS connect` p95 from **`~608 ms` to `~220 ms`** (`-64%`), and cuts Neon DB queries per connection from **6 to 1 (`-83%`)**.

### H2. Single-Region Durable Object Placement Causes Cross-Continent WAN Latency (> 100 ms Target)

- **Location:** `worker/index.ts:231` (`env.GAME.idFromName("main")`)
- **Root Cause:** A single global Durable Object pins the Cloudflare Container to one geographic region (where the DO was first instantiated). Every WebSocket frame from distant players traverses the intercontinental WAN to that single container and back.
- **Evidence:**
  - Live Production Safe Probe from South Asia: `WS ping->pong RTT` measured **`p50 = 188.48 ms`, `p95 = 409.52 ms`**; live `moveOpponentDeliveryMs` measured **`p50 = 202.69 ms`, `p95 = 300.55 ms`**.
  - Comparing `moveOpponentDeliveryMs` (`202.69 ms`) against `pingPongRttMs` (`188.48 ms`) proves server + in-container Redis processing added only **`~14.2 ms`**, while cross-region WAN RTT accounted for **`~93%`** of observed latency.
- **Impact:** Players outside the container's home continent cannot achieve `< 100 ms` p95 move delivery regardless of server optimization.
- **Recommended Fix:** Deploy regional game server pools (e.g., US-East, EU-Central, AP-South) with latency-based routing (Cloudflare Smart Placement / regional DO shards / Fly.io multi-region) for regional matchmaking, with global fallback.
- **Expected Measurable Improvement:** Brings regional player WAN RTT from `~188 ms` down to **`20–50 ms`**, enabling end-to-end p95 move delivery **under `80 ms`**.

### H3. Sequential `O(N_users + N_games)` Cluster Heartbeat Loop Every 5 Seconds

- **Location:** `backend1/src/GameManager.ts:344-363` (`tick()`)
- **Root Cause:** Every `heartbeatMs` (`5,000 ms`), `tick()` executes sequential `await` calls inside `for` loops:
  - `for (const uid of this.sockets.keys()) await presence.add(uid);`
  - `for (const [gid, game] of this.owned) { if (await games.renew(gid)) ... }`
  - `for (const gid of await games.liveIds(500)) { if (!this.owned.has(gid) && !(await games.ownerOf(gid))) ... }`
- **Evidence:** At `1,000` connected users and `500` active games, `tick()` performs **1,500+ sequential Redis round-trips every 5 seconds**. Even at local `0.20 ms` Redis latency that consumes `~300 ms` per tick; against an external managed Redis with `2–5 ms` RTT, a single `tick()` would take **`3,000–7,500 ms`** — exceeding the `5,000 ms` heartbeat interval and causing lease-renewal stalls and false game failovers!
- **Impact:** Severe scaling cliff as soon as Redis is moved out-of-container to a managed Redis service.
- **Recommended Fix:** Replace sequential `for ... await` loops with batched Redis pipelines (`redis.pipeline()` / single `SADD online:{iid} ...allUids` + pipelined `renewIfEquals` and `MGET` for orphan owner checks).
- **Expected Measurable Improvement:** Reduces `tick()` from **1,500 round-trips to 3 round-trips (`-99.8%`)**, keeping heartbeat latency `< 15 ms` even against remote managed Redis at 5,000+ users.

---

## Medium Bottlenecks

### M1. Unthrottled `POST /api/auth/ticket` Endpoint (Security & DB DoS Vector)

- **Location:** `backend1/src/http.ts:159-170`
- **Root Cause:** Unlike `/api/auth/guest`, `/api/auth/login`, and `/api/auth/signup` (which invoke `rateLimitAuth`), `POST /api/auth/ticket` applies **zero rate limiting**. Each call executes 3 PostgreSQL queries and inserts a new Redis key.
- **Evidence:** Security Audit Probe #13 (`consistency_security.mjs`): **35/35** rapid consecutive `POST /api/auth/ticket` requests succeeded with HTTP `200` (`0` HTTP `429` responses), amplifying into 105 PostgreSQL queries in < 1 second.
- **Impact:** Any single guest account can exhaust the 10-connection Neon PostgreSQL pool and degrade authentication for all users.
- **Recommended Fix:** Add per-user + per-IP Redis rate limiting on `POST /api/auth/ticket` (e.g., `30 requests / 60 s` per user/IP) alongside the DB query reduction from H1.
- **Expected Measurable Improvement:** Bounds auth DB abuse per attacker by `>95%` and returns `429` cleanly under abuse.

### M2. No Per-User Concurrent WebSocket Connection Cap (Security & Memory/Fan-Out Vector)

- **Location:** `backend1/src/index.ts:68-79`, `backend1/src/GameManager.ts:95-122`
- **Root Cause:** `GameManager.sockets` stores an unbounded `Set<WebSocket>` per `userId` with no cap on simultaneous open sockets per user or per IP.
- **Evidence:** Security Audit Probe #14 (`consistency_security.mjs`): A single guest account successfully opened **15/15** simultaneous WebSocket connections with zero rejection.
- **Impact:** One authenticated client can open hundreds of sockets, multiplying Pub/Sub fan-out and memory usage (`~0.25–0.30 MB` RSS per socket).
- **Recommended Fix:** Enforce a per-user concurrent WebSocket limit (e.g., max `5` concurrent tabs/devices; close oldest or reject with `429`/`1008` above limit).
- **Expected Measurable Improvement:** Eliminates single-account socket exhaustion attacks.

### M3. False-Healthy `/health` Window After Redis Restart (`instances: 0` Presence Blackhole)

- **Location:** `backend1/src/http.ts:344`, `backend1/src/GameManager.ts:344-363`
- **Root Cause:** After a Redis restart wipes `gambit:instances`, `/health` immediately returns HTTP `200` (`status: "ok"`) even while `instances: 0`. Until the next `tick()` fires (up to `HEARTBEAT_MS = 5,000 ms` in production), `presence.isOnline()` returns `false` for all users, causing `join_room` and matchmaking (`enqueue`) to treat online players as offline.
- **Evidence:** Fault Test 1 (`restartWipeTest`): `/health` returned HTTP `200` in `398.2 ms`, whereas functional recovery (`instances >= 1` allowing room joins) did not occur until **`2,458.7 ms`** (with `HEARTBEAT_MS=1500`; up to `5,000 ms` in production).
- **Impact:** Brief silent matchmaking/invite failures after Redis restarts while health checks falsely report healthy.
- **Recommended Fix:** Attach a `redis.on("ready", () => void manager.rehydratePresence())` listener that immediately re-registers `presence.heartbeat()` and active local users upon Redis reconnect, and include `redis.ping()` + `instances >= 1` in `/health` readiness checks.
- **Expected Measurable Improvement:** Reduces Redis-restart functional recovery time from **`2.5–5.0 s` down to `< 100 ms`**.

### M4. Full Snapshot `structuredClone` + JSON Serialization + Redis Pub/Sub Fan-Out on Every Move

- **Location:** `backend1/src/GameManager.ts:306-315`, `backend1/src/redis.ts:290-305`
- **Root Cause:** Every move calls `structuredClone(this.s)`, serializes the entire game move array and chat history (`2–8 KB`) to JSON, writes the full blob to Redis (`SET`), updates 3 keys (`zadd live`, 2× `userGame`), and publishes to 3 Redis Pub/Sub channels even when both players are connected to the same instance.
- **Evidence:** Micro-latency breakdown (`micro_latency.mjs`): `Game.move()` chess validation takes only **`0.04 ms` p50 (`0.10 ms` p95)**, while full local move delivery takes **`2.91 ms` p50 (`3.63 ms` p95)** — 98% of move processing latency is snapshot cloning, JSON serialization, and Redis MULTI + Pub/Sub round-trip. At `1,200` connections (`600` games), this drove **`57,035 Redis ops/sec`** and saturated 1 full CPU core (`106.3%`).
- **Impact:** Cuts single-node game throughput roughly in half on CPU-constrained instances and increases Redis bandwidth/op costs linearly with game length (`O(plies)` per move).
- **Recommended Fix:** Bypass Redis Pub/Sub for locally connected players (deliver directly to local `this.sockets.get(uid)` when single-instance or owner-local, keeping Redis Pub/Sub only for cross-instance subscribers) and avoid `structuredClone` by serializing `this.s` directly once.
- **Expected Measurable Improvement:** Cuts per-move CPU overhead and Redis ops by **`~40–60%`** and lowers local move delivery latency from `2.91 ms` to `< 1.2 ms`.

---

## Low Bottlenecks

### L1. Cold-Start Latency (~12–18 s) After Container + Neon Idle Sleep

- **Location:** `worker/index.ts:18` (`INACTIVITY_TIMEOUT_MS = 2h`), `backend1/src/index.ts:88` (`migrate()`), Neon scale-to-zero
- **Root Cause:** When the container sleeps after 2 hours of inactivity and Neon suspends, the first request pays container boot + Redis start + Neon wake + full `CREATE TABLE / CREATE INDEX IF NOT EXISTS` DDL migration (`migrate()`).
- **Evidence:** Observed cold-start latency of `~12–16 s` during prior production connectivity audit (`reports/GAME_SERVER_CONNECTIVITY_AUDIT.md`).
- **Impact:** Poor first-request UX after idle periods; mitigated on the frontend by cold-start retries, but still noticeable.
- **Recommended Fix:** Keep 1 warm instance (or lightweight scheduled keepalive) and skip full DDL `migrate()` on boot when a schema version marker matches.
- **Expected Measurable Improvement:** Eliminates 12–16 s cold-start stalls for first visitors.

### L2. Finished Game Persistence Drop Window During Extended PostgreSQL Outages

- **Location:** `backend1/src/GameManager.ts:322-328`, `backend1/src/retry.ts`
- **Root Cause:** `onFinished()` retries `repo.saveFinishedGame()` 5 times with exponential backoff (total window a few seconds). If Neon PostgreSQL is unreachable longer than that window, the catch handler logs `"gave up saving game"` and permanently discards the finished game record and rating update.
- **Evidence:** Fault Test 3 confirmed persistence succeeds when Postgres recovers within ~1.5 s (`pgRecoveryPersistMs: 45.9 ms`), but `GameManager.ts:328` has no dead-letter queue in Redis for outages exceeding the retry window.
- **Impact:** Rated games finishing during >10 s Neon maintenance windows would lose their durable history and Elo deltas.
- **Recommended Fix:** Push failed `GameRecord` payloads into a Redis dead-letter list (`gambit:dlq:games`) flushed periodically by `tick()` once PostgreSQL recovers (safe because `saveFinishedGame` is already idempotent via `ON CONFLICT (id) DO NOTHING`).
- **Expected Measurable Improvement:** Zero lost finished-game records across PostgreSQL outages up to hours in duration.
