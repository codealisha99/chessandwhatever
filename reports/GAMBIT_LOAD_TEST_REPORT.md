# Gambit Production Load Test Report

**Environment:** Production Edge Gateway (`https://chessandwhatever.codealisha99.workers.dev`)  
**Testing Tool:** Grafana k6 v2.4.0  
**Audit Date:** November 28, 2026  
**Commit SHA:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  

---

## 1. Executive Summary

Gambit was subjected to real-world, concurrent load testing across four distinct workloads:
1. **API Gateway Throughput:** 10 to 100 virtual users querying health, stats, live games, and leaderboards.
2. **Concurrent WebSocket Connections:** 10 to 100 simultaneous persistent connections maintaining 5-second heartbeats.
3. **Concurrent Matchmaking:** 50 players simultaneously entering the matchmaking queue.
4. **Simultaneous Real-Time Gameplay:** 50 concurrent 1v1 chess matches (100 connected players) actively submitting legal moves and computing clocks.

### Summary Scorecard

| Scenario | Load / VUs | Throughput | Error Rate | Target p95 Latency | Measured p95 | Assessment |
|---|:---:|:---:|:---:|:---:|:---:|:---:|
| API Load Test | 100 VUs | 90 req/s (8,140 reqs) | 0.00% | $\le 500$ ms | 805 ms (DB) / 222 ms (Mem) | **PARTIAL** (DB pool queue) |
| Connection Load | 100 VUs | 279 handshakes | 0.00% | $\le 1,500$ ms | 1,090 ms | **PASS** |
| Matchmaking | 50 VUs | 50 players (25 pairs) | 0.00% | $\le 5,000$ ms | 3,030 ms | **PASS** |
| 50 Simultaneous Games | 100 VUs | 350 moves | 0.00% | $\le 300$ ms | 220.64 ms | **PASS** |

---

## 2. API Load Test Results (`tests/performance/k6/api-load.js`)

- **Duration:** 1 minute 30 seconds
- **Traffic Pattern:** 5 $\rightarrow$ 25 $\rightarrow$ 50 $\rightarrow$ 100 VUs
- **Total Requests Handled:** 8,140 requests
- **Success Rate:** **100.00%** (8,140 / 8,140 successful, 0 HTTP failures)

### Latency Distribution by Endpoint

| Endpoint | Backing Architecture | Requests | Min | Med (p50) | p90 | p95 | Max |
|---|---|:---:|---:|---:|---:|---:|---:|
| `GET /api/health` | Container In-Memory | ~2,000 | 152 ms | 175 ms | 206 ms | **222 ms** | 580 ms |
| `GET /api/games/live` | Redis Sorted Set (`live`) | ~2,000 | 152 ms | 174 ms | 207 ms | **223 ms** | 682 ms |
| `GET /api/leaderboard` | Neon PostgreSQL Query | ~2,000 | 299 ms | 369 ms | 800 ms | **858 ms** | 1,260 ms |
| `GET /api/stats` | Neon DB `COUNT(*)` + Mem | ~2,000 | 301 ms | 367 ms | 808 ms | **861 ms** | 1,340 ms |

### Architectural Insight:
The database connection pool (`pg.Pool` with `max: 10`) is the primary contributor to latency degradation above 50 concurrent requests. In-memory and Redis endpoints maintained a tight 175 ms median and 222 ms p95, whereas PostgreSQL-backed endpoints queued behind connection checkout, pushing p95 to 860 ms.

---

## 3. Concurrent WebSocket Connection Results (`tests/performance/k6/connection-load.js`)

- **Concurrent Connected Sockets:** **100 players**
- **Total Handshakes Completed:** 279
- **Handshake Success Rate:** **100.00%** (0 connection failures)
- **Unexpected Disconnects:** **0**
- **Heartbeat Stability (Ping/Pong RTT):**
  - Minimum RTT: 141 ms
  - Median RTT: 168 ms
  - p90 RTT: 240.4 ms
  - p95 RTT: 303.39 ms
  - Maximum RTT: 663 ms
- **Findings:** The Cloudflare Durable Object TCP proxy and Node.js WebSocket server sustained 100 concurrent open connections without drops or packet loss.

---

## 4. Concurrent Matchmaking Workload (`tests/performance/k6/matchmaking-load.js`)

- **Concurrent Queued Players:** 50 players (25 pairs)
- **Matchmaking Success Rate:** **100.00%** (50 out of 50 players matched into games)
- **Matchmaking Invariants:**
  - `white and black distinct`: **100% verified** (no self-play)
  - `player assigned color`: **100% verified**
  - Orphaned queues: **0**
- **Match Formation Latency:**
  - Minimum: 2.41 s
  - Median: 2.92 s
  - p90: 3.00 s
  - p95: 3.03 s
  - Maximum: 3.08 s
- **Findings:** The Redis Lua script `matchPop` atomic queue operations performed without race conditions under concurrency.

---

## 5. Simultaneous 1v1 Games Benchmark (`tests/performance/k6/gameplay-load.js`)

- **Simultaneous Games:** **50 active games**
- **Concurrent Players:** **100 active connections**
- **Legal Moves Evaluated & Processed:** 350 moves
- **Move Success Rate:** **100.00%** (350 / 350 legal moves accepted and acknowledged)
- **Completed Games Total:** 100 / 100 views (50 completed matches)
- **Move Submission Latency (Client $\rightarrow$ Edge $\rightarrow$ Container $\rightarrow$ Chess.js $\rightarrow$ Redis $\rightarrow$ Broadcast):**
  - Minimum: 146 ms
  - Median (p50): **168 ms**
  - Average: 174.76 ms
  - p90: 196 ms
  - p95: **220.64 ms** (Target $\le 300$ ms: **MET**)
  - p99: **273.00 ms** (Target $\le 750$ ms: **MET**)
  - Maximum: 278 ms
- **Findings:** Real-time gameplay easily satisfies the proposed acceptance criteria under 100 concurrent players.
