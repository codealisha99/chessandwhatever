# Gambit Functional Baseline Test Report

**Environment:** Production (`https://chessandwhatever.codealisha99.workers.dev`)  
**Execution Date:** November 28, 2026  
**Test Suite:** `tests/functional/baseline_games.js`  
**Total Scenarios Tested:** 20 complete game lifecycles  
**Outcome:** **20 / 20 PASSED (100%)**  
**Total Execution Time:** 103.83 seconds  

---

## 1. Summary of Functional Capabilities Verified

| Category | Capability Tested | Status | Evidence / Notes |
|---|---|:---:|---|
| Auth & Sessions | Guest Registration (`POST /api/auth/guest`) | **PASS** | Successfully generated synthetic guest accounts and JWT tokens. |
| Auth Rate Limiting | IP Rate Limiter (`rateLimitAuth`) | **PASS** | Triggered expected HTTP 429 after 20 creations/min; backed off cleanly. |
| Security | Single-Use WS Tickets (`POST /api/auth/ticket`) | **PASS** | Tickets consumed atomically via Redis `getdel` during handshake. |
| Room Creation | Private Room Lifecycle (`create_room`) | **PASS** | 6-character room codes generated with custom time control and color. |
| Room Joining | Invitee Joining (`join_room`) | **PASS** | Non-host players joined active rooms, atomic key deletion prevented double joins. |
| Matchmaking | FIFO Queue Pairing (`queue` with `matchPop`) | **PASS** | Games 15–18 paired players atomically via Redis Lua script into 1v1 matches. |
| Chess Engine | Turn Enforcement & Clock Timers | **PASS** | Out-of-turn moves rejected with `"Not your turn"`; clocks deducted spent time. |
| Chess Engine | Rule Validation (`chess.js`) | **PASS** | Illegal moves rejected with `"Illegal move"` without modifying board state. |
| Game Completion | Checkmate Detection | **PASS** | 8 mate games (Scholar's and Fool's) triggered `game_over` with correct winner. |
| Game Completion | Resignation Lifecycle | **PASS** | Players resigned at various plies; winner awarded and ratings updated. |
| Game Completion | Draw Agreement | **PASS** | `draw_offer` emitted, opponent accepted via `draw_respond`, score 0.5 awarded. |
| Game Completion | Draw Decline | **PASS** | Declined draw reset `drawOfferFrom` to `null` and game continued legally. |
| In-Game Social | Real-Time Chat | **PASS** | White sent chat; Black received it via `chat` WebSocket event. |
| Reconnection | Disconnect & Session Resume | **PASS** | Black closed socket; White received `presence: { connected: false }`; Black reconnected with new ticket, received full `game_state`, and finished match. |
| Data Persistence | Neon PostgreSQL Storage (`/api/games/:id`) | **PASS** | All 20 games verified in Neon DB with complete PGN, moves array, and result tags. |

---

## 2. Detailed Game Log Matrix

| Game # | Scenario Name | Mode | Winner | Termination Reason | Duration | DB PGN Length | Result |
|:---:|---|:---:|:---:|---|---:|---:|:---:|
| 1 | Scholar's Mate #1 | Room | White | Checkmate | 4,915 ms | 261 chars | **PASS** |
| 2 | Scholar's Mate #2 | Room | White | Checkmate | 4,476 ms | 261 chars | **PASS** |
| 3 | Scholar's Mate #3 | Room | White | Checkmate | 3,995 ms | 261 chars | **PASS** |
| 4 | Scholar's Mate #4 | Room | White | Checkmate | 3,989 ms | 262 chars | **PASS** |
| 5 | Scholar's Mate #5 | Room | White | Checkmate | 3,907 ms | 262 chars | **PASS** |
| 6 | Fool's Mate #1 | Room | Black | Checkmate | 3,531 ms | 242 chars | **PASS** |
| 7 | Fool's Mate #2 | Room | Black | Checkmate | 3,586 ms | 242 chars | **PASS** |
| 8 | Fool's Mate #3 | Room | Black | Checkmate | 3,684 ms | 242 chars | **PASS** |
| 9 | White Resignation | Room | Black | Resignation | 3,391 ms | 233 chars | **PASS** |
| 10 | Black Resignation | Room | White | Resignation | 3,477 ms | 234 chars | **PASS** |
| 11 | Resignation after longer play | Room | White | Resignation | 3,627 ms | 243 chars | **PASS** |
| 12 | Draw Offer & Acceptance | Room | Draw | Agreement | 3,563 ms | 239 chars | **PASS** |
| 13 | Draw Offer Declined then Resign | Room | White | Resignation | 4,269 ms | 240 chars | **PASS** |
| 14 | Illegal & Out-of-turn Rejection | Room | Black | Checkmate | 4,481 ms | 242 chars | **PASS** |
| 15 | Matchmaking Queue Match #1 | Queue | Black | Resignation | 3,781 ms | 243 chars | **PASS** |
| 16 | Matchmaking Queue Match #2 | Queue | Black | Resignation | 3,523 ms | 243 chars | **PASS** |
| 17 | Matchmaking Queue Match #3 | Queue | Black | Resignation | 3,439 ms | 242 chars | **PASS** |
| 18 | Matchmaking Queue Match #4 | Queue | Black | Resignation | 3,828 ms | 243 chars | **PASS** |
| 19 | In-Game Chat & Scholar's Mate | Room | White | Checkmate | 4,914 ms | 262 chars | **PASS** |
| 20 | Mid-Game Disconnect & Reconnect | Room | White | Resignation | 6,381 ms | 233 chars | **PASS** |
