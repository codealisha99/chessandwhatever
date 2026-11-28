# Gambit Security & Penetration Audit Report

**Environment:** Production Edge Gateway (`https://chessandwhatever.codealisha99.workers.dev`)  
**Audit Date:** November 28, 2026  
**Commit SHA:** `3a1a74479184dd93b51ee34bf65737cc565f0540`  
**Test Suite:** `tests/security/concurrency_security.js`  

---

## 1. Executive Summary

A comprehensive application security audit and vulnerability assessment was conducted against the live Gambit production environment. All security controls—including authentication gating, single-use ticket patterns, WebSocket boundary enforcement, authorization checks, rate limiting, and session revocation—were tested.

### Security Test Results Matrix

| # | Security Control Tested | Attack / Misuse Vector | Expected Response | Observed Response | Status |
|:---:|---|---|---|---|:---:|
| 1 | Unauthorized WS Access | Direct connect without `ticket` or `token` | HTTP 401 Unauthorized | Socket rejected with HTTP 401 | **PASS** |
| 2 | Ticket Replay Defense | Connecting with an already used single-use ticket | HTTP 401 Unauthorized | Second connection returned HTTP 401 | **PASS** |
| 3 | Oversized WS Payload | Sending 16KB JSON payload (> 8KB server limit) | Drop socket immediately | Socket terminated (code 1009/closed) | **PASS** |
| 4 | Move Impersonation | Non-player client submitting moves to active game | Rejection / ignored | 0 unauthorized moves accepted | **PASS** |
| 5 | Duplicate Move Race | Submitting identical move in rapid parallel burst | Single application | 1 accepted, 1 rejected with error | **PASS** |
| 6 | Simultaneous Resign | Both players resigning at the identical timestamp | Deterministic finish | Exactly 1 game_over event emitted | **PASS** |
| 7 | Tampered JWT Session | Forged signature / invalid token headers | HTTP 401 Unauthorized | Returned HTTP 401 Unauthorized | **PASS** |
| 8 | Session Revocation | Requesting ticket after calling `/api/auth/logout` | HTTP 401 Unauthorized | Returned HTTP 401 Unauthorized | **PASS** |
| 9 | Auth IP Rate Limiting | Flooding `/api/auth/guest` (>20 req/min) | HTTP 429 Too Many Requests | HTTP 429 triggered on 21st attempt | **PASS** |

---

## 2. In-Depth Security Findings

### 2.1 Single-Use WebSocket Ticket Pattern
* **Mechanism:** Sockets authenticate via ephemeral tickets (`POST /api/auth/ticket`).
* **Implementation:** Stored in Redis as `ticket:<uuid>` with a 60-second TTL.
* **Consumption:** Consumed using atomic Redis `getdel(K.ticket(ticket))` during the HTTP `upgrade` handshake before socket instantiation.
* **Verification:** Replaying the ticket immediately after a successful handshake returns HTTP 401. Anonymous sockets never touch the Node.js game coordinator.

### 2.2 Server-Side Move Authorization & Turn Enforcement
* **Mechanism:** When a client sends `{ type: "move", gameId, move }`, the server validates:
  1. Does `game.colorOf(userId)` return non-null? (Is user a participant?)
  2. Does `game.colorOf(userId) === game.turn`? (Is it user's turn?)
* **Verification:** When an authenticated third-party client attempted to inject `{ from: "e2", to: "e4" }` into an active game between two other players, the command was rejected and ignored. The active game remained uncorrupted.

### 2.3 Buffer & Denial of Service Protection
* **Max Payload Restriction:** WebSocket server enforces `maxPayload: 8 * 1024` (8 KB).
* **Buffer Overflow Defense:** Sockets track `ws.bufferedAmount`. If an unreading client exceeds 1 MB (`MAX_BUFFERED_BYTES`), the server closes the socket with code 1013 (`Client too slow`).
* **Token Bucket Rate Limiting:** Sockets enforce a per-connection token bucket (12 tokens/sec, 20 strikes before socket closure with code 1008).

### 2.4 Google OAuth Session & Account Linking Hardening
* **Option A Account Linking:** Only Google accounts with `email_verified: true` can link to existing verified user accounts. Unverified accounts in PostgreSQL are protected against pre-account takeover.
* **No JWTs in URLs:** Ephemeral 32-byte authorization exchange codes are stored in Redis as SHA-256 hashes with a 60-second TTL and redeemed atomically via `POST /api/auth/exchange`.
