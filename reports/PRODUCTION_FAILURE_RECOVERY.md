# Chess and Whatever (Gambit) — Production Failure Recovery & Resilience Report

**Date:** 2026-12-04  
**Verified Commits:** `3d40d73` (hardening implementation), `4340b32` (finished-game `active_games` WAN race fix)  
**Test Evidence:** `benchmark/fault_tolerance.mjs` (staging Docker Redis 7 + PostgreSQL 17), `backend1/src/resilience.test.ts` (31/31 unit tests), live production functional suites (`tests/functional/`).

---

## 1. Executive Summary

Prior to hardening, **Chess and Whatever** ran Redis 7 inside the same Cloudflare Container (`--save "" --appendonly no`) with active game state persisted **only** in Node.js memory and ephemeral Redis. Any Cloudflare Container eviction, OOM kill, deployment restart, or co-located Redis crash caused **100% loss of all in-progress games and accepted chess moves**.

After hardening:
- Every accepted move transitions through an explicit **5-state durable workflow** backed by an additive, non-destructive PostgreSQL `active_games` table with monotonic optimistic version checks (`WHERE active_games.version < EXCLUDED.version`).
- A **simultaneous full Node.js `SIGKILL` + complete ephemeral Redis wipe** now recovers **100% of active games, exact clocks, and move histories in `697.9 ms`** with **`0` lost accepted moves**.
- `/health` and `/api/health` verify live readiness, Redis `PING`, PostgreSQL `SELECT 1`, and cluster presence (`instances >= 1`), returning **HTTP `503`** instead of false-positive `200 OK` when degraded.
- Finished games that fail PostgreSQL persistence after retries are enqueued into a **Redis Dead-Letter Queue (`gambit:dlq:games`)** and automatically flushed once PostgreSQL recovers.

---

## 2. Explicit 5-State Move Lifecycle & Invariants

Every chess move processed by `GameManager.applyMove()` ([GameManager.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/GameManager.ts#L466-L520)) executes under a per-game async mutex (`withGameLock(gameId)`) through five explicit states:

```mermaid
flowchart LR
  S1["1. Received\n(WS message parsed +\nrate-limited)"] --> S2["2. Validated\n(Game.stageMove:\nchess.js + clocks +\nclientMoveId dedup)"]
  S2 -- "duplicate clientMoveId" --> D1["Return cached\nmove event\n(idempotent)"]
  S2 -- "illegal / wrong turn" --> R1["Emit move_rejected\n+ authoritative view"]
  S2 -- "valid, version++" --> S3["3. Durably Committed\n(PostgreSQL active_games\nUPSERT with retry)"]
  S3 -- "DB commit failed" --> RB["staged.rollback()\nRestore exact board,\nFEN, clocks, version\n-> Emit move_rejected"]
  S3 -- "DB commit succeeded" --> S4["4. Acknowledged\n(staged.finalize:\nre-arm timers +\nrecord clientMoveId)"]
  S4 --> S5["5. Delivered\n(Local WS fan-out +\nRedis hot snapshot)"]
```

### Core Data-Integrity Guarantees
1. **Never acknowledge an unpersisted move (when `DURABLE_MOVES=true`, the default):** `Game.stageMove()` ([Game.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/Game.ts#L278-L398)) validates legality with `chess.js`, updates clocks/increment, increments monotonic `snapshot.version`, and serializes the snapshot **without emitting anything to sockets**. Only after `repo.commitActiveGame()` confirms durability in PostgreSQL does `staged.finalize()` arm timers and emit the move event.
2. **Exact rollback on persistence failure:** If PostgreSQL is unreachable after 2 attempts (`80 ms` backoff), `staged.rollback()` calls `chess.undo()` and restores the exact previous `fen`, `moves`, `clocks`, `turnStartedAt`, `drawOfferFrom`, `version`, and `status`. The sender receives `move_rejected` with the authoritative pre-move board state. Verified by both unit tests (`resilience.test.ts`) and staging PostgreSQL outage injection (`Fault 3`).
3. **Client-side retry idempotency (`clientMoveId`):** Optional `clientMoveId` on `move` payloads ([protocol.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/protocol.ts)) is cached (last 32 per game) so network retries after a dropped ACK return the exact original `move` event without duplicating or rejecting the ply (`moves_duplicate_total`).
4. **Monotonic optimistic concurrency:** `repo.commitActiveGame()` executes:
   ```sql
   INSERT INTO active_games (id, white_id, black_id, version, status, snapshot_json, updated_at)
   VALUES ($1, $2, $3, $4, $5, $6, now())
   ON CONFLICT (id) DO UPDATE SET
     version = EXCLUDED.version,
     status = EXCLUDED.status,
     snapshot_json = EXCLUDED.snapshot_json,
     updated_at = now()
   WHERE active_games.version < EXCLUDED.version
   ```
   A stale writer can never overwrite a newer move version.
5. **No finished-game resurrection on WAN DB lag (Commit `4340b32`):** Because `game_over` is delivered immediately while `repo.saveFinishedGame()` deletes from `active_games` asynchronously across Neon WAN (`~155 ms`), `GameManager` tracks `recentlyFinished` game IDs and checks local `owned` status + Redis snapshot status before accepting any `active_games` DB fallback row during rapid requeue or reconnect.

---

## 3. Verified Fault Injection Results (Before vs. After)

All fault tests were executed on isolated local staging Docker containers (`redis:7-alpine`, `postgres:17-alpine`, Node 24) using `benchmark/fault_tolerance.mjs`. No destructive fault injection was ever performed against live production.

| Failure Scenario | Before Hardening (`bench_fault.json`) | After Hardening (`after_fault.json`) | Verdict |
|---|---|---|---|
| **Fault 1a: Redis Pause (2s)** | Move stalled until unpause (`deliveredDuringOutage: false`), `46.2 ms` after unpause | Move delivered immediately (`deliveredDuringOutage: true`) via durable Postgres + local-first fan-out; Redis snapshot reconciled on unpause (`3` plies intact, ply 4 succeeded) | **IMPROVED** |
| **Fault 1b: Ephemeral Redis Restart Wipe** | `/health` returned false-positive `200 OK` while `instances=0` (`398.2 ms`); **`redisSnapshotPreservedAfterEphemeralRestart: false`** (100% live Redis state lost) | `/health` returned `503` until `onRedisReady` `rehydratePresence()` restored `instances >= 1` (`2,464.5 ms`) AND repopulated active game snapshots back into Redis (**`redisSnapshotPreservedAfterEphemeralRestart: true`**) | **RESOLVED** |
| **Fault 2: Full Node `SIGKILL` + Simultaneous Ephemeral Redis Wipe** | **100% active game & move loss** when Redis co-fails with Node (only survived in baseline if external Redis stayed up) | `redisCompletelyWipedDuringCrash: true`; restarted in **`697.9 ms`**; both players auto-resynced identically (`["d4","d5","c4"]`), ply 4 (`e6`) succeeded, **`acceptedMovesLostAfterFullContainerAndRedisWipe: 0`** | **RESOLVED (0 LOST MOVES)** |
| **Fault 3: PostgreSQL Outage (Pause/Unpause)** | Active moves accepted *without* DB durability; `/health` stayed `200 OK`; prolonged outage > retry window lost finished game records permanently | `/health` refused `200 OK` (`504`/`503`); unpersisted move **not** silently acknowledged (`unpersistedMoveRejectedOrHeldDuringOutage: true`); `56.1 ms` after unpause `/health` returned `200`, ply 2 succeeded, game persisted cleanly; long outages fall back to Redis DLQ (`gambit:dlq:games`) | **RESOLVED** |
| **Fault 4: Mass Disconnect (50 clients / 25 games)** | `50/50 (100%)` reconnected, `50/50 (100%)` state consistent, `p50=17.10 ms`, `p95=42.99 ms` | `50/50 (100%)` reconnected, `50/50 (100%)` state consistent, `p50=16.42 ms`, `p95=44.15 ms`, `p99=44.46 ms` | **MAINTAINED (100%)** |

---

## 4. Recovery Mechanisms & Graceful Lifecycle

### 4.1 Startup Recovery (`recoverActiveGamesFromDb`)
On container boot, `GameManager.start()` queries `repo.loadActiveGames(500)` (all rows in `active_games` with `status = 'active'` updated within the last 6 hours):
- Claims ownership lease in Redis (`games.claim(gid)`).
- Re-adopts the `Game` instance, commits its snapshot back into Redis, marks players disconnected until they reconnect (arming abandonment grace timers), and calls `game.resume()` so turn timers continue accurately across restarts.
- Increments `games_recovered_total` in `/api/metrics`.

### 4.2 On-Demand Reconnect Recovery
If a player reconnects before or outside startup recovery (or if Redis was wiped mid-flight), `GameManager.attach()` and `redirectIfPlaying()` check Redis first, then fall back to `repo.findActiveGameForUser(userId)` (guarded by `isFinishedLocally` + Redis finished-state check), call `takeoverFromSnapshot()`, and immediately push the full `game_state` resync frame.

### 4.3 Redis Reconnect Rehydration (`onRedisReady`)
`redis.ts` exposes `onRedisReady(cb)`. Whenever `ioredis` reconnects after a Redis restart or network blip, `GameManager.rehydratePresence()` immediately:
1. Refreshes `gambit:instance:<id>` heartbeat and `gambit:instances` set membership.
2. Batch-re-adds all connected local user IDs via `presence.addMany(...)`.
3. Re-claims all owned active games and re-commits their full JSON snapshots into Redis.

### 4.4 Graceful Shutdown & Connection Draining (`GameManager.shutdown`)
On `SIGTERM` / `SIGINT` ([index.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/index.ts)):
1. Sets `stopping = true` and `ready = false` so `/health` immediately returns `503` and new WS upgrades are rejected with `503`.
2. Stops the heartbeat interval and awaits all in-flight `gameLocks` and Redis `outbox` promises.
3. Checkpoints every owned active game to PostgreSQL `active_games`.
4. Releases Redis ownership leases and deletes instance presence.
5. Sends WebSocket close code `1012` (`Server restarting`) so clients trigger immediate automatic reconnection.

### 4.5 Finished-Game Dead-Letter Queue (`gambit:dlq:games`)
If `repo.saveFinishedGame(record)` fails all exponential-backoff retries during an extended PostgreSQL outage:
- `onFinished()` pushes the serialized `GameRecord` into Redis list `gambit:dlq:games` and increments `dlq_enqueued_total`.
- Every heartbeat `tick()`, `flushGameDlq()` pops up to 10 pending records and retries the idempotent ACID `saveFinishedGame` transaction (`INSERT ... ON CONFLICT (id) DO NOTHING`), incrementing `dlq_flushed_total` and invalidating leaderboard/stats caches upon success.
- Current queue depth is exposed as `dlq_pending_games` in `/api/metrics`.

---

## 5. Failure Mode & Operational Runbook

| Symptom / Alert | Diagnosis Check | Immediate Mitigation |
|---|---|---|
| `/api/health` returns `503` | Inspect JSON body `dependencies: { redis, postgres, ready }` and `instances` | If `postgres: false`, inspect Neon console/connection limits (`db_pool_waiting` in `/api/metrics`). If `redis: false`, inspect local Redis inside container or external `REDIS_URL`. |
| `moves_failed_persist_total > 0` | PostgreSQL write failures or Neon compute sleep/saturation | Check Neon region/compute autoscaling; if an emergency requires prioritizing latency over per-move durability temporarily, set Worker env `DURABLE_MOVES=0` (keeps Redis snapshots + end-of-game Postgres saves). |
| `dlq_pending_games > 0` | Finished games queued in Redis awaiting Postgres recovery | Automatically drains at up to 10 games per `5s` tick once Postgres recovers; monitor `dlq_flushed_total` returning to 0 backlog. |
| Container failed to rotate after deploy | Check `GET /api/health` `instance` ID vs previous deploy | Wait up to 4 minutes for Cloudflare DO isolate rollout; if still stale, verify `worker/index.ts` `info.image !== container.images.base` check via `npx wrangler tail`. |
| Emergency rollback to pre-hardening code | Re-deploy commit prior to `3d40d73` | **Zero destructive DB rollback required:** `active_games` table is purely additive; older code ignores it safely without errors. |
