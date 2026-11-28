# Gambit Phase 2: Independent Baseline Verification Report

**Environment:** Production Edge Gateway (`https://chessandwhatever.codealisha99.workers.dev`)  
**Frontend Deployment:** Vercel (`https://gambit-mocha.vercel.app`)  
**Architecture:** Cloudflare Workers + Durable Object (`gambit-gameserver` container, port 8080) + Redis 7 + Neon PostgreSQL  
**Audit Date:** November 28, 2026  
**Auditor:** Principal Performance & Distributed Systems Engineer  

---

## 1. Executive Summary & Audit Objectives

Phase 2 initiates an independent, rigorous re-verification of the performance and stability claims established during the initial load and security audit. The primary directive of this review is to dismantle ambiguous capacity assertions, precisely categorize load testing dimensions, and empirically account for latency discrepancies between edge, in-memory, and persistence layers.

### Key Clarifications on Previous Audit Metrics
The previous audit reported system resilience up to **250 Virtual Users (VUs)**. In distributed systems engineering, "Virtual User" without execution semantics is dangerously ambiguous. Phase 2 establishes clear definitions:

1. **HTTP Virtual Users (`stress-test.js` / `api-load.js`):**
   - 250 VUs represented asynchronous HTTP/1.1 request generators hammering REST endpoints (`/api/health`, `/api/games/live`, `/api/leaderboard`, `/api/stats`).
   - Peak throughput achieved: **347.3 req/s** (38,320 total requests in 3 minutes).
   - This measures **API gateway and ingress proxy throughput**, NOT concurrent chess players or persistent state machines.
2. **Concurrent WebSocket Players (`connection-load.js`):**
   - Exactly **100 persistent, concurrent WebSocket connections** were held simultaneously across the Cloudflare Durable Object TCP proxy into the containerized Node.js `ws` server.
   - Maintained active bidirectional ping/pong heartbeats every 5 seconds with median RTT of **168 ms** and p95 RTT of **303.39 ms**.
3. **Simultaneous 1v1 Active Chess Games (`gameplay-load.js`):**
   - Exactly **50 simultaneous games** (100 active matched players) concurrently executing chess moves, updating FEN states, ticking clocks, and publishing state changes via Redis pub/sub.
   - Move acknowledgment p95 latency: **220.64 ms** (target $\le 300$ ms: **MET**).
   - Total moves evaluated without rules engine errors: **350 legal moves**.

---

## 2. Independent Verification of Baseline Test Suites

### 2.1 Functional Baseline (`tests/functional/baseline_games.js`)
- **Protocol & Rules Verification:** 20/20 complete end-to-end games executed against the live production environment.
- **Scenarios Verified:**
  - Standard Scholar's Mate (checkmate detection).
  - Resignation protocol (mutual and unilateral).
  - Clock timeout / flagging behavior.
  - Draw negotiation (offer, decline, acceptance).
  - Reconnection and state synchronization (`game_state`).
  - Spectator attachment and broadcast delivery (`spectate` / `unspectate`).
  - Chat streaming across live game sessions.
- **Verification Result:** **PASS (20/20 completed, 100% success rate, 0 desyncs)**.

### 2.2 Security Concurrency Suite (`tests/security/concurrency_security.js`)
- **Penetration Scenarios:** 8 automated adversarial test cases executed against production:
  1. Single-use ticket enforcement (replay attack fails with 1008/1000 closure).
  2. Oversized payload defense (>64 KB rejected immediately).
  3. Player impersonation defense (attempting moves as opponent rejected).
  4. Out-of-turn and illegal move rejection.
  5. Concurrent duplicate move injection (strict sequence guarantee via game lock).
  6. Simultaneous mutual resignation (single winner resolution, no dual rating loss).
  7. Tampered JWT signature rejection.
  8. Revoked session token invalidation via Redis blacklist & DB check.
- **Verification Result:** **PASS (8/8 passed, 0 vulnerabilities detected)**.

---

## 3. Root Cause Investigation: The 858 ms vs 222 ms Latency Discrepancy

In the Phase 1 API load test, a stark discrepancy was observed between memory-backed endpoints and database-backed endpoints under 100 VUs:

| Endpoint | Backing Architecture | Measured p50 | Measured p95 | Max Latency | Discrepancy Factor |
|---|---|:---:|:---:|:---:|:---:|
| `GET /api/health` | Container In-Memory Heap | 175 ms | **222 ms** | 580 ms | Baseline (1.0x) |
| `GET /api/games/live` | Redis 7 Sorted Set (`live`) | 174 ms | **223 ms** | 682 ms | Baseline (1.0x) |
| `GET /api/leaderboard` | Neon Serverless PostgreSQL | 369 ms | **858 ms** | 1,260 ms | **3.86x degradation** |
| `GET /api/stats` | Neon PostgreSQL `COUNT(*)` | 367 ms | **861 ms** | 1,340 ms | **3.88x degradation** |

### Root Cause Analysis

1. **Connection Pool Bottleneck (`pg.Pool` with `max: 10`):**
   - The Node.js server initializes `pg.Pool` with `max: 10` connections:
     ```typescript
     export const pool = new pg.Pool({
       connectionString: config.databaseUrl,
       max: 10,
       idleTimeoutMillis: 30_000,
       connectionTimeoutMillis: 20_000,
     });
     ```
   - When 100 concurrent VUs hit `/api/leaderboard` and `/api/stats` at 90 req/s, 90 concurrent requests compete for 10 connection slots.
   - 80+ requests are queued in the Node.js event loop waiting for a `client` to be checked in (`pool.connect()`).
   - The queue wait time ($\sim 500\text{--}600$ ms) accounted for $>65\%$ of the total 858 ms p95 latency.

2. **Absence of Query-Level Caching:**
   - Both `/api/leaderboard` and `/api/stats` queried PostgreSQL directly on **every incoming HTTP request**.
   - Leaderboard executes:
     ```sql
     SELECT id, username, email, COALESCE(email_verified, false) AS email_verified,
            rating, games, wins, losses, draws, is_guest, created_at
     FROM users
     WHERE NOT is_guest AND games > 0
     ORDER BY rating DESC, wins DESC LIMIT $1;
     ```
   - Stats executes dual subqueries:
     ```sql
     SELECT (SELECT COUNT(*) FROM users WHERE NOT is_guest) AS players,
            (SELECT COUNT(*) FROM games) AS games;
     ```
   - Under heavy load, executing sequential count scans and sorting on every request over-saturates the connection pool.

3. **Network Round-Trip to Neon Serverless:**
   - The container communicates with Neon PostgreSQL over external TCP/TLS across WAN. Each query incurs roundtrip latency ($\approx 40\text{--}70$ ms network latency).
   - In contrast, Redis 7 runs in-container (or local network), responding in $<1$ ms.

---

## 4. Phase 2 Action Plan & Objectives

To eliminate this bottleneck and ensure Gambit scales safely past 100 concurrent players:
1. **Workstream B (Database Optimization):** Create optimal composite partial indexes on `users` and `games` to minimize query execution cost; evaluate Cloudflare Hyperdrive edge pooling.
2. **Workstream C (Redis Caching):** Implement a 15-second TTL Redis cache for `/api/leaderboard` and `/api/stats` with event-driven invalidation upon game completion (`GameManager.onFinished()`).
3. **Workstream D (Rating System Integrity):** Fix default rating presentation so zero-game players display as `UNRATED` rather than 1200; evaluate Glicko-2 migration.
4. **Workstream E (Guest Practice Mode):** Verify unauthenticated Stockfish practice isolation from competitive databases.
5. **Workstream F & G (Resilience & Security):** Test failure recovery and audit access controls.
6. **Workstream H (Second-Gen Load Test):** Validate sustained 100-player (50 games) and extended capacity (150-200 players).
