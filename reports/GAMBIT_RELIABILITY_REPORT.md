# Gambit Reliability & Failure Recovery Report

**Environment:** Production (`https://chessandwhatever.codealisha99.workers.dev`)  
**Audit Date:** November 28, 2026  
**Commit SHA:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  

---

## 1. Reliability Assessment Overview

Gambit's real-time architecture is designed for fault tolerance across transient network drops, client browser refreshes, and multi-instance failovers. Reliability testing evaluated:
1. Mid-game socket disconnections and state restoration.
2. Heartbeat ping-pong stability under concurrent load.
3. Unexpected disconnect rates under 100 concurrent player loads.
4. Redis pub/sub delivery sequencing.
5. In-container instance lifecycle and crash recovery.

---

## 2. Reconnection & Session Restoration

### Test Scenario (Game 20 of Functional Baseline)
1. Two players engaged in an active 5+3 rated game.
2. Black's socket was abruptly terminated after ply 2.
3. Server detected disconnection within 1 heartbeat cycle:
   - Updated `s.connected.black = false`.
   - Broadcasted `{ type: "presence", gameId, color: "black", connected: false, abandonMs: 30000 }` to White.
   - Armed 30-second abandonment forfeit timer.
4. Black reconnected after 3 seconds with a newly generated single-use ticket.
5. Upon authentication, `GameManager.attach()`:
   - Detected active game via `games.activeOf(userId)`.
   - Fetched snapshot from Redis.
   - Pushed complete `{ type: "game_state", game: viewOf(snap, userId) }` to Black's new socket.
   - Cleared abandonment timer and broadcasted `{ type: "presence", connected: true }` to White.
6. Gameplay resumed normally without loss of clocks or move history.

---

## 3. WebSocket Stability Under Load

* **Total Concurrent Player Workloads Tested:** 100 concurrent players (279 total sessions in connection load test + 100 in gameplay test).
* **Unexpected Disconnects:** **0** (all closed sockets had exit code 1000 normal closure).
* **Heartbeat Ping-Pong Round Trip Time:**
  - Minimum: 141 ms
  - Median: 168 ms
  - p90: 240.4 ms
  - p95: 303.39 ms
  - Maximum: 663 ms
* **Finding:** Node.js WebSocket heartbeats (`25s` server ping, `5s` test client ping) maintained connectivity across the Cloudflare Durable Object TCP proxy without timeouts or zombie sockets.

---

## 4. Failover & Instance Takeover Model

```
[ Instance A (Owner) ]                 [ Redis ]                  [ Instance B ]
         |                                 |                             |
     Game active                           |                             |
         | ---- commit(snap, channels) --> |                             |
         | ---- renew(owner, 15s) -------> |                             |
         X (Crash / Restart)               |                             |
                                           |                             |
                                    Lease expires (15s)                  |
                                           | <--- tick() sees orphan --- |
                                           | <--- claim(owner) --------- |
                                           | ---- load(snap) ----------> |
                                                                    Game adopted!
                                                                    Clocks resume
```

1. **Snapshot Authority:** Every move is committed to Redis key `game:<gid>` before or concurrently with pub/sub delivery.
2. **Lease Guard:** Games are owned via Redis key `game:<gid>:owner` with 15-second TTL.
3. **Takeover Mechanism:** `GameManager.takeover(gid)` detects unowned live games, claims the lease via compare-and-swap, loads the snapshot, restores timers from absolute epoch timestamps, and resumes play.
4. **Data Loss Invariant:** Clocks and board state are restored to the exact millisecond of the last move.
