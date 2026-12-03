# Gambit (Chess and Whatever) — Production Server Connectivity, Game Modes & Time-Control Audit

**Date:** 2026-12-03  
**Production Frontend:** `https://gambit-mocha.vercel.app` (Vercel)  
**Production Backend Gateway:** `https://chessandwhatever.codealisha99.workers.dev` (Cloudflare Workers + Durable Object Container `gambit-gameserver`)  
**Audited Commit / Deployment:** Commit `692bf04` · Cloudflare Worker Version `ca897410-bbdd-426d-8cb3-12a113f6dab5` · GitHub Actions Run `47189394557`

---

## 1. Executive Summary

Users attempting to start games across Bullet, Blitz, Rapid, and Classical time controls encountered `"Can't reach the server. Is it running?"` and intermittent matchmaking / WebSocket connection failures in production.

A systematic audit of the live Cloudflare Worker, Durable Object Container (`gambit-gameserver`), Node.js game server, Redis 7 coordination layer, Neon PostgreSQL database, Vercel frontend, and CI/CD pipeline identified **five concrete production defects** across the request path:

1. **Per-request container readiness probe overhead and unrecovered cold starts (`worker/index.ts`)**: Every single HTTP request and WebSocket upgrade executed `container.inspect()`, `container.setInactivityTimeout()`, and an internal `http://container/health` HTTP probe (which triggered ~15 Redis operations) with a tight 1,000 ms abort timeout before forwarding traffic. Under concurrent WebSocket handshakes or container cold starts (~16 s container boot + Neon DB wake + schema migration), requests timed out or failed with un-retried errors.
2. **CORS header mismatch on Vercel preview deployments (`worker/index.ts`)**: `OPTIONS` preflight fell back to `Access-Control-Allow-Origin: *`, while actual `GET`/`POST` responses omitted `Access-Control-Allow-Origin` for non-production `https://gambit-*.vercel.app` preview origins, causing browsers to reject `fetch()` with `TypeError: Failed to fetch` and surface `"Can't reach the server. Is it running?"`.
3. **Zero frontend retry tolerance for container cold starts (`frontend/src/lib/api.ts`)**: Any transient `502`/`503`/`504` or connection reset while the Cloudflare Container woke from inactivity immediately threw `ApiError(0, "Can't reach the server. Is it running?")`.
4. **Ghost matchmaking queue entries when switching time controls (`backend1/src/GameManager.ts`, `backend1/src/redis.ts`)**: Calling `enqueue(userId, tc)` did not remove the player from their previous time-control queue, allowing a player who switched from Bullet (`1+0`) to Blitz (`3+2`) to remain in `gambit:queue:1+0` and be matched into an incompatible `1+0` game. Additionally, Redis errors inside `rateLimited()` previously bubbled up as HTTP 500 on auth endpoints instead of failing open cleanly.
5. **Blocked Cloudflare CI/CD deployment pipeline (`backend1/src/redis.ts`, `backend1/src/cache.test.ts`)**: `npm test` hung indefinitely on unclosed `ioredis` retry handles when Redis was absent in GitHub Actions, causing every `Deploy to Cloudflare` workflow run since Nov 28 to time out at 6 hours.

All five issues were fixed, verified locally, deployed to Cloudflare Workers/Containers and Vercel, and independently verified end-to-end against live production across all four time-control categories.

### Time-Control Category Audit Status (Post-Deploy Production Verification)

| Category | Audited Time Controls | Matchmaking | Initial Clocks & First-Move Timer | Move Sync & Legality | Clock Tick & Increment | Live Production Status |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| **Bullet** | `1+0`, `2+1` | PASS | PASS (`60s` / `120s`, `30s` first-move) | PASS | PASS (`+0s` / `+1s` verified) | **PASS** |
| **Blitz** | `3+0`, `3+2`, `5+0` | PASS | PASS (`180s` / `180s` / `300s`, `30s` first-move) | PASS (illegal move rejected on `3+0`) | PASS (`+0s` / `+2s` / `+0s` verified) | **PASS** |
| **Rapid** | `10+0`, `15+10` | PASS | PASS (`600s` / `900s`, `30s` first-move) | PASS | PASS (`+0s` / `+10s` verified) | **PASS** |
| **Classical** | `30+0` | PASS | PASS (`1800s`, `30s` first-move) | PASS | PASS (`+0s` verified) | **PASS** |

---

## 2. Actual Deployment Topology (Verified)

Inspection of `wrangler.jsonc`, `worker/index.ts`, `backend1/Dockerfile`, and Cloudflare deployment telemetry established the actual production topology:

- **Frontend:** React + Vite SPA deployed on Vercel (`https://gambit-mocha.vercel.app`), calling `https://chessandwhatever.codealisha99.workers.dev/api/*` and `wss://chessandwhatever.codealisha99.workers.dev/ws?ticket=<single-use-ticket>`.
- **Backend Gateway:** Cloudflare Worker (`chessandwhatever`, `worker/index.ts`) routing `/api/*`, `/ws`, and `/health` to a singleton Durable Object (`GameServer`, ID `idFromName("main")`).
- **Game Server & Redis 7:** Cloudflare Container (`gambit-gameserver`, ID `ad0dabe9c10f4ba28a9a3456a9baea95`, instance size `basic`, 2-hour inactivity timeout). Per `backend1/Dockerfile`, **Redis 7 runs locally inside the same container** (`redis-server --save '' --appendonly no --daemonize yes` on `localhost:6379`) alongside the Node.js HTTP/WebSocket server on `0.0.0.0:8080`.
- **Persistent Database:** External Neon PostgreSQL (`DATABASE_URL` Worker secret; auto-suspends when idle).
- **Configured Worker Secrets (names verified via `wrangler secret list`; values omitted):** `AUTH_SECRET`, `DATABASE_URL`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`.

---

## 3. Root Causes & Exact Failing Components

| # | Defect | Exact Failing Component(s) | Root Cause Mechanism |
| :-: | :--- | :--- | :--- |
| 1 | High request latency, concurrent WS timeouts & cold-start 503s | `worker/index.ts` (`GameServer.fetch`, `startAndWaitForPort`) | Every HTTP/WS request unconditionally awaited `startAndWaitForPort()`, executing `container.inspect()`, `setInactivityTimeout()`, and an internal `GET http://container/health` (1 s timeout) before proxying. Concurrent WS upgrades queued behind repeated readiness probes (reproduced: 15 s WS open timeout under 6 concurrent clients), and container restarts mid-flight failed without recovery. |
| 2 | `"Can't reach the server"` on Vercel preview origins & insecure preflight wildcard | `worker/index.ts` (`handleCorsPreflight`, `addCorsHeaders`) | `handleCorsPreflight()` returned `Access-Control-Allow-Origin: *` for unrecognized origins, while `addCorsHeaders()` omitted `Access-Control-Allow-Origin` for Vercel preview origins (`https://gambit-*.vercel.app`). Browsers blocked the actual response with a CORS error (`TypeError: Failed to fetch`), which `api.ts` mapped to `"Can't reach the server. Is it running?"`. |
| 3 | Immediate failure during container wake | `frontend/src/lib/api.ts` (`api()`) | `fetch()` made a single attempt with no retry on transient `502`/`503`/`504` or network errors during container startup (~16 s cold boot + Neon wake). |
| 4 | Cross-time-control ghost matchmaking & Redis rate-limit 500s | `backend1/src/GameManager.ts` (`enqueue`), `backend1/src/redis.ts` (`queue.match`, `rateLimited`) | `enqueue(userId, tc)` called `rooms.closeFor(userId)` but did not call `queue.leave(userId)`, leaving the player queued in their prior time control (`gambit:queue:{oldTc}`). `queue.match()` unconditionally deleted `userQueue(opp)` instead of compare-and-delete. `rateLimited()` did not catch transient Redis errors. |
| 5 | Blocked Cloudflare CI/CD deploys | `backend1/src/redis.ts` (`closeRedis`), `backend1/src/cache.test.ts` | `ioredis` clients opened at module import retried indefinitely when Redis was absent; `closeRedis()` called `.quit()` on unconnected clients and `cache.test.ts` never closed handles, hanging `npm test` until GitHub Actions hit its 6-hour job limit. |

---

## 4. Evidence from Production Probes & Logs

### Pre-Deploy Production Evidence

1. **Cold-start latency probe (`GET https://chessandwhatever.codealisha99.workers.dev/api/health`)**:
   - First request after container idle took **~16 seconds** while container boot, local Redis startup, Neon PostgreSQL wake, and `migrate()` completed.
   - Warm baseline latencies on pre-deploy Worker version `a6088626-535e-427f-b10b-ecd5446481df` (container instance `...-14310a`):
     - `/api/health`: `356–800 ms`
     - `/api/stats`: `410–602 ms`
     - `POST /api/auth/guest`: `616–1086 ms`
2. **Direct CORS defect reproduction (pre-deploy)**:
   - `OPTIONS /api/auth/guest` with `Origin: https://gambit-git-main-codealisha99s-projects.vercel.app` returned `HTTP/2 204` with `access-control-allow-origin: *`.
   - `POST /api/auth/guest` with the same preview `Origin` returned `HTTP/2 200` with **no `Access-Control-Allow-Origin` header**, reproducing the browser `Failed to fetch` block.
   - Pre-deploy automated Test 2 failed: `AssertionError: '+'*' !== 'https://gambit-git-main-codealisha99s-projects.vercel.app'`.
3. **Direct concurrent WebSocket timeout reproduction (pre-deploy)**:
   - Launching 6 concurrent WebSocket connections in Test 9 against pre-deploy Worker resulted in `Error: conc-2: WS open timeout` (>15,000 ms) due to per-request readiness probing overhead.
4. **Direct ghost-queue matchmaking reproduction (pre-deploy)**:
   - Pre-deploy automated Test 7 (Player A queues `1+0`, switches directly to `3+2`; Player B queues `1+0`) failed:
     ```
     ✖ 7. Cross-time-control isolation and queue switching never creates ghost queue matches
       Error: switch-B: timed out waiting for pB waits in 1+0 (buffered: game_state)
     ```
     Player B was erroneously matched with Player A into a `1+0` game even though Player A had switched to `3+2`.
5. **CI/CD pipeline failure evidence (`gh run list` / `gh run view 46949014270`)**:
   - Five consecutive `Deploy to Cloudflare` runs (`464859...`, `468626...`, `468705...`, `469091...`, `46949014270`) terminated as `cancelled` after `6h0m17s` (`The job has exceeded the maximum execution time of 6h0m0s`) because `npm test` hung in `cache.test.ts` on unclosed `ioredis` sockets.

---

## 5. Reproduction Steps

1. **CORS mismatch on preview origin:**
   - Send `OPTIONS https://chessandwhatever.codealisha99.workers.dev/api/auth/guest` and `GET https://chessandwhatever.codealisha99.workers.dev/api/health` with `Origin: https://gambit-git-main-codealisha99s-projects.vercel.app`.
   - Pre-fix: preflight returned `*` and `GET`/`POST` omitted `Access-Control-Allow-Origin`.
   - Post-fix: both preflight and response return `Access-Control-Allow-Origin: https://gambit-git-main-codealisha99s-projects.vercel.app` with `Vary: Origin`; untrusted origins receive `403` on preflight and no ACAO header.
2. **Ghost matchmaking on time-control switch:**
   - Connect Players A, B, and C over WebSocket.
   - Player A sends `{"type":"queue","tc":"1+0"}`, then immediately sends `{"type":"queue","tc":"3+2"}`.
   - Player B sends `{"type":"queue","tc":"1+0"}`.
   - Pre-fix: Player A and Player B immediately receive `game_state` for `1+0`.
   - Post-fix: Player B waits in `1+0`; when Player C sends `{"type":"queue","tc":"3+2"}`, Player A and Player C match in `3+2`.
3. **Concurrent WebSocket connection & matchmaking storm:**
   - Run `node --test tests/functional/connectivity_timecontrols.test.mjs`.
   - Pre-fix: concurrent WS upgrades timed out (`>15 s`) and Tests 2 & 7 failed.
   - Post-fix: all 9 tests pass in `43.6 s` with 6 concurrent players forming 3 disjoint games in `3.88 s`.

---

## 6. Fixes Implemented

1. **Cloudflare Worker Durable Object proxy (`worker/index.ts`)**:
   - Cached container readiness (`this.ready`) and image-version check (`this.imageChecked`) inside `GameServer` so warm requests proxy directly to port `8080` without redundant `container.inspect()`, `setInactivityTimeout()`, or internal `/health` probes.
   - Refreshed the 2-hour inactivity timeout asynchronously via `ctx.waitUntil(...)` at most once every 5 minutes (`TIMEOUT_REFRESH_INTERVAL_MS`).
   - Added single automatic cold-recovery retry with buffered non-WS JSON request bodies if `getTcpPort(PORT).fetch()` fails due to an unexpected container crash/restart.
   - Extended cold-start readiness probe budget to 120 attempts × 2,000 ms timeout (250 ms interval) and cleared `ready`/`imageChecked` in `observeExit().finally(...)`.
   - Unified CORS allowlisting via `getAllowedOrigin()`: allows configured `ALLOWED_ORIGINS` plus project Vercel previews (`/^https:\/\/gambit-[a-z0-9-]+\.vercel\.app$/`), returns `403` on disallowed preflight origins, and omits `Access-Control-Allow-Origin` on disallowed responses.
2. **Matchmaking queue switching & Redis resilience (`backend1/src/GameManager.ts`, `backend1/src/redis.ts`)**:
   - Updated `GameManager.enqueue(userId, tc)` to call `await Promise.all([queue.leave(userId), rooms.closeFor(userId)])` before `queue.match(userId, tc)`.
   - Updated `queue.match()` to clear the opponent's queue marker atomically via `redis.delIfEquals(K.userQueue(opp), tc)`.
   - Wrapped `rateLimited()` in `try/catch` to log a warning and fail open cleanly on transient Redis errors instead of returning HTTP 500.
   - Updated `closeRedis()` to call `disconnect()` when an `ioredis` client is not in `ready` state, preventing hangs during shutdown and tests.
3. **Frontend cold-start retry (`frontend/src/lib/api.ts`)**:
   - Added bounded retry (2 retries at `700 ms`, `1500 ms`) for idempotent `GET` requests, `POST /auth/guest`, and `POST /auth/ticket` when `fetch()` throws a network error or receives `502`/`503`/`504`.
   - Non-idempotent auth mutations (`/auth/login`, `/auth/signup`) and `4xx` responses are never retried.
4. **CI test teardown & automated test coverage**:
   - Added `after(() => closeRedis())` in `backend1/src/cache.test.ts` so `npm test` terminates cleanly in CI.
   - Added unit tests in `frontend/tests/api.test.ts` and `backend1/src/resilience.test.ts`.
   - Added end-to-end production/staging integration suite in `tests/functional/connectivity_timecontrols.test.mjs`.

---

## 7. Files Changed

| File | Change Type | Purpose |
| :--- | :--- | :--- |
| `worker/index.ts` | Modified | Fast warm-path proxying, throttled inactivity refresh, automatic cold recovery retry, extended readiness budget, strict unified CORS with Vercel preview support |
| `backend1/src/GameManager.ts` | Modified | Leave previous time-control queue before enqueuing a new time control |
| `backend1/src/redis.ts` | Modified | Atomic `delIfEquals` in `queue.match()`, graceful fail-open on Redis errors in `rateLimited()`, non-hanging `closeRedis()` |
| `backend1/src/cache.test.ts` | Modified | Close Redis handles in `after()` hook to fix CI test hang |
| `frontend/src/lib/api.ts` | Modified | Bounded cold-start retry on transient network/`502`/`503`/`504` errors for `GET`, `/auth/guest`, and `/auth/ticket`; safe `import.meta.env?.` access |
| `backend1/src/resilience.test.ts` | Added | Unit tests for all 8 Bullet/Blitz/Rapid/Classical time controls, clock/increment math, and `rateLimited()` Redis outage handling |
| `frontend/tests/api.test.ts` | Added | Unit tests for cold-start retry and non-retry boundaries in `api()` |
| `tests/functional/connectivity_timecontrols.test.mjs` | Added | Automated 9-test end-to-end integration suite covering all 15 connectivity, time-control, reconnect, and concurrent matchmaking scenarios |
| `reports/GAME_SERVER_CONNECTIVITY_AUDIT.md` | Added | This audit and verification report |

---

## 8. Tests Executed

| Suite | Command | Environment |
| :--- | :--- | :--- |
| Workspace typecheck & production build | `npm run typecheck` (`backend1 tsc --noEmit`, `frontend tsc -b && vite build`, `worker tsc --noEmit`) | Local + GitHub Actions CI |
| Backend unit tests | `npm test` (`backend1/src/**/*.test.ts`) | Local + GitHub Actions CI |
| Frontend unit tests | `npm --prefix frontend test` (`frontend/tests/**/*.test.ts`) | Local |
| End-to-end connectivity & time-control integration suite | `node --test tests/functional/connectivity_timecontrols.test.mjs` | Live production (`https://chessandwhatever.codealisha99.workers.dev`) |
| Real browser E2E UI verification | Headless Chromium script clicking Bullet (`1+0`), Blitz (`3+2`), Rapid (`10+0`), Classical (`30+0`) | Live production frontend (`https://gambit-mocha.vercel.app`) |

---

## 9. Test Results

### Local & CI Verification (Post-Fix)

- **`npm run typecheck`:** PASS (0 errors; Vite production bundle built in `121 ms`).
- **`npm test` (Backend):** **29 passed, 0 failed, 5 skipped** (DB/Redis-integration tests skipped when local Postgres/Redis not running) in **`7.73 s`** — previously hung for 6+ hours.
  - Includes `all Bullet, Blitz, Rapid, and Classical time controls parse and initialize exact clocks and increments` (PASS) and `rateLimited fails open gracefully when Redis throws an error` (PASS).
- **`npm --prefix frontend test`:** **21 passed, 0 failed** in **`2.98 s`**.
  - Includes all 3 new retry/error-handling tests for `frontend/src/lib/api.ts`.

### Live Production Integration Suite (`tests/functional/connectivity_timecontrols.test.mjs`)

**Result: 9 passed, 0 failed (`43.60 s`) against `https://chessandwhatever.codealisha99.workers.dev`**

| # | Scenario Verified | Result | Production Evidence |
| :-: | :--- | :---: | :--- |
| 1 | Worker `/health`, `/api/health`, `/api/stats` & container telemetry | **PASS** | New container instance `...-60db7d`; `/api/health=261ms`, `/health=303ms`, `/api/stats=468ms` |
| 2 | CORS for production origin, Vercel preview origin, and untrusted origin | **PASS** | `204` + exact origin echo for prod & preview; `403` + no ACAO header for `https://evil.example.com` |
| 3 | WebSocket single-use ticket handshake & replay rejection | **PASS** | First WS upgrade succeeded with `hello`; replaying identical ticket was rejected |
| 4 | Authenticated private invite room create, join & abort | **PASS** | Host created `3+2` room, joiner joined by room code, both synced `game_state` and aborted cleanly |
| 5 | All 8 Bullet / Blitz / Rapid / Classical time controls end-to-end | **PASS** | `1+0` (`qEUUwNlj`), `2+1` (`UNnft746`, `+1s` inc verified), `3+0` (`LYmguANx`, illegal move rejected), `3+2` (`BVZ9-kMt`, `+2s` inc verified), `5+0` (`1JRLieg5`), `10+0` (`_ZzARaOg`), `15+10` (`9XKpof2f`), `30+0` (`GONcaHMM`) |
| 6 | Matchmaking queue cancel | **PASS** | `cancel_queue` cleared `lobby.queuedFor` to `null`; subsequent player did not match |
| 7 | Cross-time-control isolation & direct queue switching | **PASS** | Player A switched `1+0 -> 3+2`; Player B waited in `1+0` (zero ghost match); Player C matched A in `3+2` |
| 8 | Disconnect, opponent presence notification & reconnect resync | **PASS** | Opponent received `{ type: "presence", color: "white", connected: false, abandonMs: 60000 }`; reconnecting client received full `game_state` (`2` plies preserved) and opponent received `connected: true` |
| 9 | Concurrent matchmaking (6 simultaneous players on `5+0`) | **PASS** | Completed in `3.88 s`; formed 3 disjoint games (`4wAn4JVp`, `y5hk3ujG`, `EdAC61ct`), 0 duplicates/self-matches |

### Real Browser Verification (`https://gambit-mocha.vercel.app`)

Headless Chromium navigated to `https://gambit-mocha.vercel.app`, established an authenticated guest session + WebSocket connection (`101 Switching Protocols` on `wss://chessandwhatever.codealisha99.workers.dev/ws?ticket=<redacted>`), and clicked through all four time-control categories:

- **Bullet (`1+0`):** `connStatus: "Connected"`, `toasts: []`
- **Blitz (`3+2`):** `connStatus: "Connected"`, `searching: ["3+2SEARCHING...0:02"]`, `toasts: []`
- **Rapid (`10+0`):** `connStatus: "Connected"`, `searching: ["10+0SEARCHING...0:02"]`, `toasts: []`
- **Classical (`30+0`):** `connStatus: "Connected"`, `searching: ["30+0SEARCHING...0:02"]`, `toasts: []`
- **Failed HTTP/WS requests or CORS console errors:** **0**

---

## 10. Production Deployment Verification

- **GitHub Actions Cloudflare Deploy:** Run [`47189394557`](https://github.com/codealisha99/chessandwhatever/actions/runs/47189394557) completed with **`success`** in `1m41s` (all steps passed: `npm ci`, `npm run typecheck`, `npm test`, `Deploy to Cloudflare`, `Verify production health`).
- **Cloudflare Worker Deployment:** Version `ca897410-bbdd-426d-8cb3-12a113f6dab5` active at `100%` (`Created: 2026-12-03T19:51:57.112Z`).
- **Cloudflare Container Rollout:** Verified container instance rotated from pre-deploy `...-14310a` to post-deploy `...-60db7d`.
- **Vercel Frontend Deployment:** Verified live at `https://gambit-mocha.vercel.app` (`HTTP/2 200`, `last-modified: Thu, 03 Dec 2026 20:12:10 GMT`, updated bundles `assets/api-Fy0pJXI_.js` and `assets/index-B4rBMlh8.js`).
- **Warm Latency Improvement:** `/api/health` dropped from `356–800 ms` pre-deploy to `250–261 ms` post-deploy, and 6-player concurrent WebSocket handshake + matchmaking improved from `>15 s` timeout failure to `3.88 s` end-to-end completion.

---

## 11. Remaining Risks & Operational Considerations

1. **In-container Redis ephemeral live state:** Because Redis 7 runs inside the single `gambit-gameserver` Cloudflare Container (`--save '' --appendonly no`), any container eviction, crash, or inactivity sleep (after 2 hours idle) resets active in-memory games, waiting queues, and single-use WS tickets. Completed games, user profiles, sessions, and Elo ratings remain safely persisted in Neon PostgreSQL. If zero-downtime live game preservation across deploys/restarts becomes a requirement, moving Redis to an external managed Redis instance (e.g., Upstash/Redis Cloud) is recommended.
2. **Cold-start window (~12–18 s after 2+ hours idle):** When both the Cloudflare Container and Neon PostgreSQL wake simultaneously from complete inactivity, the very first request still incurs container boot + DB wake + migration latency. The Worker readiness probe now waits up to ~30+ seconds cleanly and `frontend/src/lib/api.ts` retries transient 502/503/504 errors, dramatically reducing user-visible errors, though a dedicated "Waking up game server..." UI banner would further improve perceived UX on cold boots.
3. **Production Redis outage boundary:** Scenario 15 (Redis failure handling) was verified via automated unit tests (`backend1/src/resilience.test.ts` and `backend1/src/cache.test.ts`) rather than intentionally terminating `redis-server` inside the live production container, to avoid disrupting active users. Because Redis runs on `localhost:6379` inside the container, a Redis process crash would cause matchmaking/live-game Redis calls to fail until container restart; adding a process supervisor or health-check failure trigger on Redis ping failure in `/health` is a worthwhile future hardening step.
4. **Shared-IP authentication rate limit (`20 req/min`):** `/api/auth/guest`, `/api/auth/login`, and `/api/auth/signup` share a `20/min` per-IP Redis rate limit (`AUTH_MAX_PER_WINDOW = 20`). Users behind a shared corporate/campus NAT launching >20 guest sessions in one minute could hit HTTP `429`.
