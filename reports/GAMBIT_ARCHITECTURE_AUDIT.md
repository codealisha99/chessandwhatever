# Gambit (Chess and Whatever) System Architecture Audit

**Author:** Principal Distributed Systems & Performance Engineering  
**Date:** November 28, 2026  
**Repository:** `chessandwhatever`  
**Git Commit:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  
**Environments Audited:** Production Gateway (`https://chessandwhatever.codealisha99.workers.dev`), Vercel Frontend (`https://gambit-mocha.vercel.app`), Container Game Server (`gambit-gameserver` on port 8080)

---

## 1. Verified System Architecture

```
[ Client Browser (React + Vite SPA) ]
             |
             | HTTPS / WSS
             v
[ Cloudflare Worker Edge Gateway (worker/index.ts) ]
   ├── Static Asset Servicing (Vercel SPA Primary / Workers Assets Fallback)
   ├── Edge CORS Preflight Validation (0ms anycast)
   ├── Strict Client IP Forwarding (`CF-Connecting-IP` -> `x-forwarded-for`)
   └── Durable Object Namespace `GAME` (`GameServer` class)
             |
             | Internal Private DO Network (HTTP/1.1 + WS Upgrade proxying, port 8080)
             v
[ Cloudflare Container: Node.js Game Server (backend1/src) ]
   ├── HTTP API Routes (`/api/auth/*`, `/api/health`, `/health`)
   ├── WebSocket Server (`/ws` with single-use ticket authentication)
   ├── In-Memory Game Instances (`GameManager`, `Game` with `chess.js`)
   ├── Redis Clustered Bus & State Sync (`ioredis`)
   └── PostgreSQL Connection Pool (`pg.Pool`, max 10 conns)
             |                          |
             v                          v
[ Redis 7 (In-Container / Remote) ]    [ Neon Serverless PostgreSQL ]
   ├── Queue FIFO (`matchPop` Lua)        ├── `users` (credentials, ratings)
   ├── Leases (`K.owner(gid)`)            ├── `sessions` (revocations)
   ├── Snapshots (`K.game(gid)`)          ├── `games` (move histories, PGN)
   └── Pub/Sub (`ch:user:*`, etc.)        └── `provider_identities` (OAuth)
```

---

## 2. Request & Connection Lifecycles

### 2.1 HTTP Request Lifecycle
1. **Edge Entry:** The browser issues HTTP requests to `https://chessandwhatever.codealisha99.workers.dev/api/...`.
2. **Worker Routing:** `worker/index.ts` intercepts the request:
   - Evaluates `OPTIONS` preflight requests immediately at the edge.
   - Forwards `/api/*` and `/health` requests to the `GameServer` Durable Object.
3. **DO Container Dispatch:** `GameServer.fetch()` starts/inspects the container instance and proxies the request to `http://container:8080` over TCP port 8080 with `redirect: "manual"` and client IP in `x-forwarded-for`.
4. **API Execution:** `http.ts` processes authentication, rate limiting (auth endpoints rate-limited to 20 req/min per IP via Redis token bucket), database queries, and returns JSON.

### 2.2 WebSocket Connection Lifecycle
1. **Ticket Generation:** The client calls `POST /api/auth/ticket` with `Authorization: Bearer <JWT>`.
2. **Redis Ticket Storage:** The server writes `ticket:<uuid>` with payload `{ userId, sessionId }` and a 60-second TTL.
3. **WSS Handshake:** The client connects to `wss://chessandwhatever.codealisha99.workers.dev/ws?ticket=<uuid>`.
4. **Edge Proxy:** Worker initiates a WebSocket handshake to the container TCP port.
5. **Atomic Ticket Consumption:** Container HTTP server intercepts the `upgrade` event:
   - Reads and atomically deletes the ticket using `redis.getdel(K.ticket(ticket))`.
   - Validates session activity against Redis revocation key and PostgreSQL `sessions` table.
   - Verifies the user exists in PostgreSQL.
6. **Socket Attachment:** Upon passing upgrade authentication, `GameManager.attach()`:
   - Creates a local socket rate-limiter bucket (12 tokens/sec, max 20 strikes before 1008 close).
   - Subscribes the instance to Redis pub/sub channel `ch:user:<userId>`.
   - Adds the user to instance presence set `online:<instanceId>`.
   - Transmits a `hello` message containing user profile, ratings, active time controls, and queued/room status.
   - If an active game exists, transmits full `game_state` and announces presence to the game owner.

---

## 3. Matchmaking Lifecycle
1. **Enqueue:** Client sends `{ type: "queue", tc: "<tc_id>" }` over WebSocket.
2. **Atomic Pairing via Lua Script (`matchPop`):**
   - Script runs `LREM queue:<tc> 0 <userId>` to prevent duplicates.
   - Executes `LPOP queue:<tc>`.
   - If an opponent ID is returned:
     - Deletes `user:<opponent>:queue`.
     - Validates opponent presence (`presence.isOnline(opponent)`) and active game status.
     - Selects random colors (`[w, b]`).
     - Spawns game via `startGame(whiteId, blackId, tc)`.
   - If no opponent is waiting:
     - Executes `RPUSH queue:<tc> <userId>`.
     - Sets `user:<userId>:queue` pointing to the time control.
     - Emits `lobby` status update.

---

## 4. Game State & Move Lifecycle

### 4.1 State Authority Model
* **Authoritative Engine:** In-memory `Game` class utilizing `chess.js` hosted on the owning server instance.
* **Lease-Based Ownership:** The instance that created or adopted the game holds a Redis key `game:<gid>:owner` with a 15-second TTL (`renewIfEquals` heartbeated every 1,000 ms in `tick()`).
* **Snapshot Persistence:** Every move, resignation, draw offer, or clock tick snapshot is serialized as `GameSnapshot` JSON to Redis (`game:<gid>`) with a 6-hour TTL.
* **Outbox Delivery Queue:** `GameManager.deliver()` chains async executions per game (`outbox.get(game.id)`) guaranteeing that Redis snapshot commits and pub/sub message publications to `ch:user:<whiteId>`, `ch:user:<blackId>`, and `ch:watch:<gid>` occur in strict chronological sequence.

### 4.2 Move Submission & Validation
1. Client sends `{ type: "move", gameId, move: { from, to, promotion } }`.
2. If the client socket is connected to a non-owning instance, that instance routes the command over `ch:instance:<ownerInstanceId>`.
3. The owner executes `game.move(userId, input)`:
   - Verifies game is active.
   - Verifies user is a participant.
   - Verifies it is user's turn.
   - Applies move to `chess.js` instance. If illegal, emits `move_rejected` to user.
   - Deducts spent time from player clock; adds increment if moves $\ge 2$.
   - Checks for game-ending conditions: checkmate, stalemate, 3-fold repetition, 50-move rule, insufficient material.
   - Re-arms turn timer for the next player.
   - Emits updated `game_state` through the outbox to Redis and both players.

### 4.3 Game Completion & PostgreSQL Persistence
1. When game ends (mate, resign, timeout, draw, abort):
   - Computes Elo rating adjustments using standard FIDE logistic formula (`eloDelta()`).
   - Compiles full PGN including headers, timestamps, and move array.
   - `repo.saveFinishedGame(record)` initiates a PostgreSQL transaction:
     - `INSERT INTO games ... ON CONFLICT (id) DO NOTHING RETURNING id` (idempotency guard prevents duplicate processing).
     - Single atomic `UPDATE users` applying rating delta, incrementing games, wins, losses, or draws.
     - Commits transaction.
   - Schedules memory and Redis eviction after `finishedGameTtlMs` (15 minutes).

---

## 5. Critical Dependencies & Resource Limits

| Component | Technology | Role | Capacity Limits / Bottlenecks |
|---|---|---|---|
| Edge Gateway | Cloudflare Workers | Proxy, SSL termination, CORS | 50ms CPU time per request; WebSocket message limits |
| Container Server | Cloudflare Containers | Game engine, HTTP/WS server | 1 vCPU, 1–4GB RAM; single Node.js event loop |
| Memory / Clocks | Node.js Runtime | `chess.js` validation, timers | JavaScript single-threaded event loop saturation |
| In-Memory Store | Redis 7 | Pub/Sub, Matchmaking, Snapshots | Memory consumption per snapshot, single Redis thread |
| Persistent DB | Neon PostgreSQL | Users, Auth, Game History | Connection pool (max 10 per instance), connection wake latency |

---

## 6. Identified Bottlenecks & Failure Modes

1. **Database Connection Starvation:** `pg.Pool` defaults to `max: 10`. High concurrency game completion spikes could exhaust the pool if transactions stall.
2. **Redis Pub/Sub Latency Under Heavy Concurrency:** Each move publishes to 2 user channels and 1 watch channel. At 50 simultaneous games (100 moves/sec), this creates ~300 pub/sub messages/sec.
3. **Single Node.js Process Event Loop:** If move validation or JSON serialization blocks the event loop, WebSocket heartbeats (`ping`/`pong` every 25s) may timeout.
4. **Owner Lease Takeover Stalls:** If an instance crashes, its lease expires after 15 seconds. Games pause until another instance's `tick()` detects the orphaned game and claims it.
