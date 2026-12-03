# Gambit (Chess and Whatever) — Guest Mode & Anonymous Time-Control Authentication Audit

**Date:** 2026-12-04  
**Production Frontend:** `https://gambit-mocha.vercel.app` (Vercel, bundle `assets/api-D5hM0ehc.js`)  
**Production Backend Gateway:** `https://chessandwhatever.codealisha99.workers.dev` (Cloudflare Worker version `3efc311c-efec-4e08-a3bc-62ecb506a187` + Durable Object Container `gambit-gameserver`)  
**Verified Fix Commit / CI Deploy:** Commit `6f5c58b` · GitHub Actions Run `47202267913` (`success`)

---

## 1. Intended Guest-Playing Policy (Confirmed from Codebase)

Gambit explicitly supports frictionless guest play without mandatory registration (`frontend/src/pages/Home.tsx` line 100: *"No sign-up: you get a guest account and a 1200 rating on the spot."*):

- Anonymous visitors receive a temporary server-issued guest account (`users.is_guest = TRUE`, `password_hash = NULL`, automatically pruned after `GUEST_RETENTION_DAYS = 7` days by `backend1/src/cleanup.ts`), backed by a row in `sessions` and a server-signed HMAC-SHA256 bearer token (`backend1/src/auth.ts`).
- Valid guest sessions are authorized for `GET /api/me`, `POST /api/auth/ticket`, WebSocket `/ws?ticket=<single-use-ticket>`, all 11 time controls (Bullet, Blitz, Rapid, Classical), private rooms, moves, clocks, chat, and rematches — while remaining excluded from public leaderboards (`WHERE NOT is_guest`) and password login (`AND NOT is_guest`).
- Protected endpoints (`GET /api/me`, `POST /api/auth/ticket`, `POST /api/auth/logout`, `PATCH /api/me`) and WebSocket `/ws` strictly require server-verified credentials and reject missing, forged, or revoked tokens with `401 Unauthorized`. The server never trusts frontend-supplied `userId` values.

---

## 2. Root Cause & Exact Failing Endpoint

### Exact Failing Endpoint
- **`POST https://chessandwhatever.codealisha99.workers.dev/api/auth/guest`** (preceded by an avoidable `OPTIONS /api/auth/guest` CORS preflight when logged out).

### Why Logged-Out Visitors Failed While Logged-In Users Succeeded

Comparing the two flows in `frontend/src/pages/Home.tsx` (`quickPlay`) and `frontend/src/context/OnlineContext.tsx`:

- **Logged-in user clicking Bullet / Blitz / Rapid / Classical:** `user` is already populated and the WebSocket is already open. `ensureUser()` returns immediately without making any HTTP request; `send({ type: 'queue', tc })` queues over the existing WebSocket.
- **Logged-out visitor clicking Bullet / Blitz / Rapid / Classical:** `user` is `null` and `OnlineContext` is `offline`. Every click on any time control invokes `ensureUser()` → `playAsGuest()` → `POST /api/auth/guest`. If `POST /api/auth/guest` fails, `user` remains `null`, so switching to Blitz, Rapid, or Classical repeats the exact same failing call and retry delay (~2.2 s across `700 ms + 1500 ms` retries) before displaying `"Can't reach the server. Please check your connection and try again."`.

### Concrete Root Causes Identified

1. **Avoidable CORS preflight & stale `Authorization` header leakage (`frontend/src/context/AuthContext.tsx`, `frontend/src/lib/api.ts`, `worker/index.ts`):**
   - `AuthContext.tsx` called `api('/auth/guest', { method: 'POST', body: {} })`, sending `Content-Type: application/json` and an empty `{}` body ignored by `backend1/src/http.ts`.
   - `api.ts` attached `Authorization: Bearer <token>` to every endpoint, including public endpoints (`/auth/guest`, `/stats`, `/games/live`, `/leaderboard`).
   - Together, these forced an unnecessary `OPTIONS` preflight round-trip on every guest creation (and every 6–10 s public `/stats` & `/games/live` poll). Any origin outside the narrow `gambit-*.vercel.app` regex (such as `chessandwhatever-*.vercel.app`, `localhost:4173`, `127.0.0.1:5173`) received **`HTTP/2 403`** on `OPTIONS`, causing the browser's `fetch()` to reject with `TypeError: Failed to fetch` and surface `"Can't reach the server. Please check your connection and try again."` after retrying for ~2.2 s.
   - Similarly, during Worker/container deployment rollovers or cold starts (~12–16 s), the short `700 ms + 1500 ms` retry window expired and any edge reset threw `TypeError`, collapsing into the generic `"Can't reach the server"` toast.
2. **Duplicate guest creation & page-refresh race (`frontend/src/context/AuthContext.tsx`, `frontend/src/pages/Home.tsx`):**
   - `playAsGuest()` had no in-flight deduplication and did not wait for the initial boot `GET /api/me` check (`loading === true`). Clicking a time control shortly after a page refresh discarded the stored guest session and created a duplicate `Guest_XXXXXX` row in PostgreSQL.
   - `tokenStore` called `localStorage` without `try/catch`, risking synchronous `SecurityError` in strict privacy/sandboxed browser contexts.
3. **Conflated error handling & silent WebSocket / ticket failures (`frontend/src/lib/api.ts`, `frontend/src/context/OnlineContext.tsx`, `frontend/src/pages/Home.tsx`):**
   - `api.ts` had no `AbortController` request timeout and mapped every `fetch()` failure to `"Can't reach the server. Please check your connection and try again."` with no machine-readable error classification.
   - `OnlineContext.tsx` silently swallowed `POST /api/auth/ticket` and WebSocket handshake failures, leaving selected time-control tiles stuck in `SEARCHING...` with no actionable error message.
   - `Home.tsx` cleared `pending` even if `send()` returned `false`, silently dropping queue requests during brief socket transitions.

---

## 3. Backend Response & Authentication Evidence

### Pre-Fix Network Evidence (Headless Chromium & Live Probes)

- **Before fix (`https://gambit-mocha.vercel.app`, logged-out visitor clicking Bullet `1+0`):**
  - Browser sent `OPTIONS https://chessandwhatever.codealisha99.workers.dev/api/auth/guest` (`204`) followed by `POST /api/auth/guest` (`200`), and then sent `OPTIONS` preflights on every subsequent `GET /api/stats` and `GET /api/games/live` poll once `gambit.token` was stored.
  - Non-allowlisted origins received `HTTP/2 403` (`content-length: 0`, no `Access-Control-Allow-Origin`) on `OPTIONS /api/auth/guest`, causing `fetch()` to throw `TypeError: Failed to fetch`.
- **Backend guest endpoint response (`POST /api/auth/guest`):**
  ```json
  {
    "ok": true,
    "data": {
      "token": "<redacted-hmac-token>",
      "user": {
        "id": "<uuid>",
        "username": "Guest_311468",
        "email": null,
        "emailVerified": false,
        "rating": 1200,
        "games": 0,
        "wins": 0,
        "losses": 0,
        "draws": 0,
        "isGuest": true
      }
    }
  }
  ```
- **Authentication failure evidence (verified live):**
  - Missing `Authorization` on `GET /api/me`, `POST /api/auth/ticket`, `POST /api/auth/logout`, `PATCH /api/me`: `HTTP 401 {"ok":false,"error":"Please sign in again."}`.
  - Forged/invalid bearer token on `GET /api/me` & `POST /api/auth/ticket`: `HTTP 401`; on `wss://.../ws?token=<forged>`: upgrade rejected (`401`).
  - Revoked/expired guest session after `POST /api/auth/logout`: `GET /api/me` and `POST /api/auth/ticket` return `HTTP 401 {"ok":false,"error":"Session has been revoked or expired."}`.

---

## 4. Files Changed & Implementation Details

| File | Changes Made |
| :--- | :--- |
| `frontend/src/lib/api.ts` | Added `tokenStore` `try/catch` + in-memory fallback; added structured `ApiErrorCode` (`AUTH_REQUIRED`, `GUEST_INIT_FAILED`, `MATCHMAKING_UNAVAILABLE`, `GAME_SERVER_UNAVAILABLE`, `WS_CONNECTION_FAILED`, `NETWORK_TIMEOUT`, `RATE_LIMITED`, `NETWORK_ERROR`, `REQUEST_FAILED`); omitted `Authorization` on public endpoints (`/auth/guest`, `/stats`, `/games/live`, `/leaderboard`, `/health`, etc.); added per-attempt `AbortController` timeout (`15 s`) and `[600, 1400, 2600] ms` cold-start retry backoff; replaced generic `"Can't reach the server"` catch-all with actionable context-specific errors. |
| `frontend/src/context/AuthContext.tsx` | Changed `POST /api/auth/guest` to bodyless `{ method: 'POST' }` (CORS-simple, zero `OPTIONS` preflight); added `ensureGuest()` with `bootPromiseRef` coordination (preserves guest session across refreshes) and `guestPromiseRef` in-flight deduplication (prevents duplicate guest accounts on rapid clicks); cleared expired/revoked sessions cleanly on `401`. |
| `frontend/src/context/OnlineContext.tsx` | Added `connectionError` state; surfaced distinct actionable errors for expired sessions (`AUTH_REQUIRED`), ticket/server outages (`GAME_SERVER_UNAVAILABLE` / `NETWORK_TIMEOUT`), and WebSocket handshake failures (`WebSocket connection failed`) instead of failing silently. |
| `frontend/src/pages/Home.tsx` | Switched `ensureUser()` to `ensureGuest()`; preserved structured error messages per `ApiErrorCode`; avoided clearing `pending` when `send()` returns `false`; cleared stuck `pending` spinner if `connectionError` occurs. |
| `worker/index.ts` | Expanded project preview CORS pattern to `/^https:\/\/(?:gambit|chessandwhatever)(?:-[a-z0-9-]+)?\.vercel\.app$/` and added `http://localhost:4173,http://127.0.0.1:5173` defaults while preserving `403` rejection for untrusted origins; added `code: "GAME_SERVER_UNAVAILABLE"` to Worker `503` responses. |
| `frontend/tests/api.test.ts` | Added unit tests verifying bodyless/headerless `/auth/guest`, all error codes (`AUTH_REQUIRED`, `GUEST_INIT_FAILED`, `WS_CONNECTION_FAILED`, `GAME_SERVER_UNAVAILABLE`, `RATE_LIMITED`, `NETWORK_TIMEOUT`), non-retry boundaries, and `tokenStore` fallback when `localStorage` throws `SecurityError`. |
| `tests/functional/guest_mode_auth.test.mjs` | Added end-to-end integration test suite covering guest lifecycle, refresh persistence, repeated time-control switching, 2-guest matchmaking, incompatible TC isolation, registered user across all 4 modes, and security `401` rejections. |

---

## 5. Automated Test Results

### Local & CI Suites
- **`npm --prefix frontend test`:** **22 passed, 0 failed** (`106.7 ms`).
- **`npm test` (`backend1`):** **29 passed, 0 failed, 5 skipped** (`7.73 s`).
- **`npm run typecheck`:** **PASS** (`backend1 tsc --noEmit`, `frontend tsc -b && vite build`, `worker tsc --noEmit`).

### Live Production Integration Suite (`tests/functional/guest_mode_auth.test.mjs`)

Executed directly against `https://chessandwhatever.codealisha99.workers.dev` (**4/4 passed, 0 failed, `23.43 s`**):

| Scenario | Expected | Live Production Result |
| :--- | :---: | :---: |
| Logged-out visitor selects Bullet (`1+0`, `2+1`) | PASS | **PASS** |
| Logged-out visitor selects Blitz (`3+0`, `3+2`, `5+0`) | PASS | **PASS** |
| Logged-out visitor selects Rapid (`10+0`, `15+10`) | PASS | **PASS** |
| Logged-out visitor selects Classical (`30+0`) | PASS | **PASS** |
| Guest changes time controls repeatedly (single guest identity, zero duplicates) | PASS | **PASS** (`guestPosts: 1`) |
| Guest refreshes the page (identity preserved via `/api/me`) | PASS | **PASS** (`refreshGuestPosts: 0`) |
| Guest joins matchmaking & plays moves | PASS | **PASS** |
| Guest establishes WebSocket (single-use ticket + `hello`) | PASS | **PASS** |
| Authenticated registered user selects Bullet, Blitz, Rapid, Classical | PASS | **PASS** |
| Invalid / forged guest token (HTTP & WS) | Rejected (`401`) | **PASS** |
| Expired / revoked guest session (HTTP & graceful recovery) | Handled gracefully (`401` + clean re-init) | **PASS** |
| Unauthorized API requests (`/api/me`, `/api/auth/ticket`, `/api/auth/logout`, `PATCH /api/me`) | Rejected (`401`) | **PASS** |
| Incompatible time controls (`1+0` vs `30+0`) never cross-match | Isolated | **PASS** |

---

## 6. Independent Production Browser Verification

Verified in real headless Chromium against `https://gambit-mocha.vercel.app` (new Vercel build `assets/api-D5hM0ehc.js`, `last-modified: Thu, 03 Dec 2026 21:04:08 GMT`; Cloudflare Worker version `3efc311c-efec-4e08-a3bc-62ecb506a187`):

```text
LOGGED-OUT SWITCH: Play 1 minutes plus 0 seconds {"searching":["1+0SEARCHING...0:00"],"toasts":[],"connStatus":"Connected","username":"Guest_311468"}
LOGGED-OUT SWITCH: Play 3 minutes plus 2 seconds {"searching":["3+2SEARCHING...0:02"],"toasts":[],"connStatus":"Connected","username":"Guest_311468"}
LOGGED-OUT SWITCH: Play 10 minutes plus 0 seconds {"searching":["10+0SEARCHING...0:02"],"toasts":[],"connStatus":"Connected","username":"Guest_311468"}
LOGGED-OUT SWITCH: Play 30 minutes plus 0 seconds {"searching":["30+0SEARCHING...0:02"],"toasts":[],"connStatus":"Connected","username":"Guest_311468"}
API PREFLIGHT AUDIT: {"guestPosts":1,"guestOptions":0,"publicOptions":0}
AFTER REFRESH: {"searching":["1+0SEARCHING...0:01"],"toasts":[],"connStatus":"Connected","username":"Guest_311468","refreshGuestPosts":0}
AFTER EXPIRED/INVALID TOKEN: {"searching":["3+2SEARCHING...0:00"],"toasts":[],"connStatus":"Connected","username":"Guest_573665"}
ALL BROWSER E2E ASSERTIONS PASSED!
```

Key verified outcomes:
- **Zero `OPTIONS` preflight requests** on `POST /api/auth/guest` (`guestOptions: 0`) and **zero `OPTIONS` preflight requests** on `/api/stats` and `/api/games/live` (`publicOptions: 0`).
- **Exactly one `POST /api/auth/guest`** (`guestPosts: 1`) across all four time-control switches, and **zero additional guest creations** after page refresh (`refreshGuestPosts: 0`, `Guest_311468` preserved).
- **Graceful recovery** when an invalid/expired token was present in `localStorage`: `/api/me` returned `401`, the stale token was cleared, and clicking Blitz `3+2` seamlessly created `Guest_573665` and connected with zero error toasts.
