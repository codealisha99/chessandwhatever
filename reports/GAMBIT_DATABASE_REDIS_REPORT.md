# Gambit Database & Redis Performance Report

**Environment:** Production (Neon PostgreSQL & Redis 7)  
**Audit Date:** November 28, 2026  
**Commit SHA:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  

---

## 1. PostgreSQL (Neon Serverless) Architecture & Analysis

### 1.1 Connection Pool Profile
* **Driver:** `pg` (`node-postgres`)
* **Pool Size:** `max: 10`
* **Idle Timeout:** 30,000 ms
* **Connection Timeout:** 20,000 ms (accommodates Neon cold-start wake latency)

### 1.2 Performance Under Load
Under the 100-VU load test (`api-load.js`), database endpoints exhibited clear connection checkout queueing:
- `GET /api/leaderboard`: median 369 ms, p95 **858 ms**, max 1,260 ms.
- `GET /api/stats`: median 367 ms, p95 **861 ms**, max 1,340 ms.

### 1.3 Transaction Isolation & Game History Writes
* **Atomic Finish Transaction (`repo.saveFinishedGame`):**
  ```sql
  BEGIN;
  INSERT INTO games (id, white_id, black_id, white_rating, black_rating, white_delta, black_delta,
         tc, result, reason, pgn, moves, started_at, ended_at)
  VALUES ($1, ..., $14)
  ON CONFLICT (id) DO NOTHING RETURNING id;

  -- If inserted rowCount == 0, ROLLBACK immediately (idempotency guard)
  UPDATE users SET rating = GREATEST(100, rating + $1), games = games + 1, ... WHERE id = $whiteId;
  UPDATE users SET rating = GREATEST(100, rating + $2), games = games + 1, ... WHERE id = $blackId;
  COMMIT;
  ```
* **Concurrency Verification:**
  - In all 20 functional baseline games and 50 simultaneous k6 games, 100% of finished games persisted without orphaned records.
  - Retrying `saveFinishedGame` with the same game ID is completely idempotent; rating updates are applied exactly once.

---

## 2. Redis 7 Performance & State Coordination

### 2.1 Custom Lua Script Efficiency
1. **`matchPop` (Matchmaking FIFO):**
   ```lua
   redis.call('LREM', KEYS[1], 0, ARGV[1])
   local opp = redis.call('LPOP', KEYS[1])
   if opp then return opp end
   redis.call('RPUSH', KEYS[1], ARGV[1])
   return false
   ```
   - **Characteristics:** Atomically pairs players without race conditions or locks.
   - **Performance:** Handled 50 concurrent players in 2.86s average duration without self-pairing or duplicate assignments.
2. **`renewIfEquals` / `swapIfEquals` (Lease Management):**
   - Atomically extends game ownership leases only if the current instance still owns the key.
   - Prevents split-brain clock execution.

### 2.2 Pub/Sub Throughput
* Under 50 simultaneous games (350 moves), Redis processed:
  - ~1,050 move notification messages published across `ch:user:*` and `ch:watch:*`.
  - Zero dropped messages or out-of-order deliveries.
* The per-game sequential delivery outbox (`this.outbox.get(game.id)`) ensures snapshot writes and pub/sub emits maintain FIFO order.

---

## 3. Bottleneck Identification & Recommendations

1. **Database Connection Pool Exhaustion:**
   - *Current:* `max: 10` connections per container.
   - *Issue:* High concurrent game completion or leaderboard reads queue up behind pool locks.
   - *Recommendation:* Enable Cloudflare Hyperdrive connection pooling to accelerate Neon query latency, or add an in-memory cache with 10-second TTL for `/api/leaderboard` and `/api/stats`.
2. **Leaderboard & Stats Caching:**
   - Caching `GET /api/leaderboard` for 15 seconds in Redis would eliminate >90% of database read queries under load.
