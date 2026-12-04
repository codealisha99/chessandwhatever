# Chess and Whatever (Gambit) — Production Security & Abuse-Control Audit

**Date:** 2026-12-04  
**Verified Commits:** `3d40d73`, `4340b32`  
**Test Evidence:** `benchmark/consistency_security.mjs` (`13/13 PASS` under strict defaults), `tests/functional/guest_mode_auth.test.mjs` (`4/4 PASS` on live production), `benchmark/production_probe.mjs` live security spot checks.

---

## 1. Executive Summary

The pre-hardening audit (`reports/CHESS_AND_WHATEVER_PERFORMANCE_AUDIT.md`) identified two verified **Medium-severity security gaps** (11/13 checks passing) alongside an auth-revocation caching risk during zero-DB WS upgrade optimization.

All identified security gaps have been **closed and verified**:
- **13 / 13 (100%)** automated security & consistency checks pass under default production configuration (`after_security.json`).
- **4 / 4 (100%)** live production guest/auth security tests pass (`guest_mode_auth.test.mjs`).
- Live production edge security spot checks pass (`GET /api/auth/me` unauthenticated → `401`, `POST /api/auth/ticket` unauthenticated → `401`, disallowed CORS `Origin: https://evil.example.com` preflight → `403`).
- **Zero security controls were weakened or bypassed** to improve benchmark throughput.

---

## 2. Before vs. After Security Verification Matrix

| # | Security / Integrity Control | Baseline (`bench_security.json`) | Hardened (`after_security.json`) | Evidence |
|---|---|---|---|---|
| 1 | Unauthenticated WS upgrade rejected | PASS (`401`) | **PASS (`401`)** | `statusCode: 401` |
| 2 | Forged JWT rejected on HTTP & WS | PASS (`401` / `401`) | **PASS (`401` / `401`)** | `httpStatus: 401`, `wsStatus: 401` |
| 3 | Single-use WS ticket replay rejected (`GETDEL`) | PASS (`401`) | **PASS (`401`)** | `replayStatus: 401`, counter `ticket_replay_attempts_total` |
| 4 | Revoked session rejected immediately after logout | PASS (`401`) | **PASS (`401`)** | Instant Redis revocation (`revocation.isRevoked`) + Postgres `sessions.revoked_at` |
| 5 | Concurrent conflicting & replayed moves → 1 ply, 0 duplicates | PASS (`1` accepted, `12` rejected) | **PASS (`1` accepted, `12` rejected)** | `withGameLock` + `stageMove` + `clientMoveId` dedup |
| 6 | Opponent piece moves & illegal moves rejected server-side | PASS (`Illegal move`) | **PASS (`Illegal move`)** | Authoritative server-side `chess.js` |
| 7 | Cross-game isolation (non-participant move/resign/abort/chat) | PASS (`intruderCausedMutation: false`) | **PASS (`intruderCausedMutation: false`)** | Counter `unauthorized_game_actions_total` |
| 8 | Malformed messages rejected & oversized (>8 KiB) closed | PASS (`1009`) | **PASS (`1009`)** | `maxPayload: 8192` |
| 9 | Final board position, move history, and DB record match 100% | PASS (`6` plies, exact FEN, `0-1`) | **PASS (`6` plies, exact FEN, `0-1`)** | ACID `saveFinishedGame` + `active_games` cleanup |
| 10 | WS message flood rate-limited & terminated | PASS (`1008`, `Rate limit exceeded`) | **PASS (`1008`, `Rate limit exceeded`)** | Token bucket (`12 msg/s`, 3 strikes) + `rate_limit_triggers_total` |
| 11 | HTTP `POST /api/auth/guest` per-IP rate limit (`20/min`) | PASS (`20× 200`, `5× 429`) | **PASS (`20× 200`, `5× 429`)** | Distributed Redis fixed-window limiter |
| 12 | **`POST /api/auth/ticket` per-IP & per-user rate limiting** | **FAIL** (`35× 200`, `0× 429`) — **Medium Vulnerability** | **PASS (`19× 200`, `16× 429`)** | `ticket-ip` (`60/min`) + `ticket-user` (`20/min`) in `http.ts` |
| 13 | **Per-user concurrent WebSocket connection cap** | **FAIL** (`15` simultaneous sockets for 1 user) — **Medium Vulnerability** | **PASS (`5` open, `5` rejected with `429`)** | `MAX_WS_PER_USER=5`, `MAX_WS_PER_IP=100`, `MAX_WS_TOTAL=2000` |

---

## 3. Hardened Controls Implemented

### 3.1 Distributed Auth & Ticket Rate Limiting ([http.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/http.ts))
- **`POST /api/auth/ticket`** now enforces two independent distributed Redis rate limits before querying PostgreSQL:
  - Per-IP: `TICKET_RATE_MAX_PER_IP` = `60` requests / `60s` (`ticket-ip:<ip>`).
  - Per-user: `TICKET_RATE_MAX_PER_USER` = `20` requests / `60s` (`ticket-user:<userId>`).
- Returns HTTP `429` with `Retry-After` semantics and increments `rate_limit_triggers_total`.
- Cloudflare Worker overwrites (never appends) `x-forwarded-for` with `cf-connecting-ip` ([worker/index.ts](file:///Users/alisha/Desktop/chessandwhatever/worker/index.ts#L119)), preventing client IP spoofing.

### 3.2 WebSocket Upgrade & Connection Abuse Controls ([index.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/index.ts), [GameManager.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/GameManager.ts#L140-L159))
- **WS upgrade rate limits:** Distributed per-IP (`WS_UPGRADE_RATE_MAX_PER_IP=120/min`) and per-user (`WS_UPGRADE_RATE_MAX_PER_USER=30/min`) checked during HTTP→WS upgrade (`429 Too Many Requests`).
- **Concurrent socket caps:** Enforced in `GameManager.checkConnectionLimits(userId, ip)` before upgrading:
  - `MAX_WS_PER_USER = 5` → HTTP `429`
  - `MAX_WS_PER_IP = 100` → HTTP `429`
  - `MAX_WS_TOTAL = 2000` → HTTP `503`
- **Spectator cap:** `MAX_WATCHERS_PER_GAME = 500` enforced in `GameManager.spectate()`.
- **Frame & backpressure caps:** `maxPayload = 8192` bytes (close `1009`), `MAX_BUFFERED_BYTES = 262144` bytes (close `1013` slow-consumer eviction), per-socket token bucket `12 msg/s` with 3-strike termination (close `1008`).

### 3.3 Zero-DB WS Ticket Security & Instant Session Revocation ([http.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/http.ts), [redis.ts](file:///Users/alisha/Desktop/chessandwhatever/backend1/src/redis.ts))
- Tickets use `crypto.randomBytes(32).toString("base64url")` (256-bit cryptographic entropy) with a **30-second TTL** and atomic single-use `GETDEL` consumption in Redis.
- Ticket payload embeds `{ userId, sessionId, user, issuedAt }`, eliminating 3 Neon PostgreSQL queries on WS upgrade (`ws_upgrade_ms p50 = 1.21 ms` live) **without compromising revocation**:
  - `POST /api/auth/logout` writes `revocation.markSessionRevoked(sessionId)` in Redis (TTL 24h) and terminates live sockets for that `sessionId`.
  - `POST /api/auth/logout-all` and `POST /api/auth/reset-password` write `revocation.markUserRevoked(userId)` in Redis (TTL 24h) and terminate all live sockets for that `userId`.
  - During WS upgrade, `revocation.isRevoked(userId, sessionId, issuedAt)` verifies in `< 1 ms` via Redis that neither the session nor user was revoked after ticket issuance.
  - Legacy `?token=` WS connections still verify full JWT signature + `revocation.isRevoked()` + `repo.findUserWithSession()` (single indexed SQL JOIN).

### 3.4 CORS & Origin Enforcement ([worker/index.ts](file:///Users/alisha/Desktop/chessandwhatever/worker/index.ts#L29-L70))
- Strict origin allowlist (`https://gambit-mocha.vercel.app`, `https://chessandwhatever.codealisha99.workers.dev`, validated Vercel preview regex, localhost dev).
- Untrusted origins receive `403` on preflight (`disallowedOriginPreflightStatus: 403` verified live).

---

## 4. Remaining Security Hardening Recommendations (Post-Mission Backlog)

1. **Protect `GET /api/metrics` with an optional bearer token (`METRICS_TOKEN`):** Currently `/api/metrics` exposes operational counters/histograms (zero PII, zero secrets, low-cardinality only) publicly for easy verification. Before pointing external Prometheus/Grafana scrapers at production, gate `/api/metrics` with a shared `METRICS_TOKEN` header or Worker-level route check.
2. **Per-user room-creation & matchmaking churn throttle:** Add a dedicated `10/min` room-create limit to prevent a single authenticated user from churning short-lived Redis room keys.
3. **Cloudflare WAF / Edge Rate Limiting:** Layer Cloudflare Edge rate-limiting rules in front of `/api/auth/login`, `/api/auth/register`, and `/api/auth/guest` to shed volumetric L7 floods before traffic invokes the Durable Object.
4. **HSTS & Security Headers on Worker responses:** Add `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, and `Referrer-Policy` headers at the Worker edge for `/api/*` responses.
