# Gambit Guest Practice Mode & Session Isolation Report

**Environment:** Production Web Frontend (`https://gambit-mocha.vercel.app/computer`)  
**Feature:** Unrated Practice Mode & Session Boundaries  
**Audit Date:** November 28, 2026  
**Auditor:** Principal Frontend Architect & Product Security Engineer  

---

## 1. Executive Summary

A critical user acquisition and onboarding requirement for Gambit is **Guest Practice Mode**: visitors must be able to explore the application, test their chess ability against an engine or play pass-and-play locally with zero barriers (no registration, no email entry, no guest token provisioning), while remaining completely isolated from rated competitive infrastructure.

Phase 2 completed an architectural audit and functional verification of Gambit's practice capabilities, confirming that the practice mode operates entirely client-side, incurs zero database or server load, and maintains strict session boundary isolation.

---

## 2. Technical Architecture of Practice Mode

### 2.1 Route & Access Control (`frontend/src/App.tsx`)
```tsx
<Route path="computer" element={<Computer />} />
```
- **Access Policy:** Publicly accessible at `/computer`.
- **Authentication Guard:** None. Unauthenticated visitors can directly navigate to the route.
- **Session State:**
  ```tsx
  const { user } = useAuth();
  const playerName = user?.username ?? 'You';
  ```
  If a user is logged in, their username is displayed on their strip; if not logged in, their label defaults to `'You'`. Neither state communicates with the backend server.

### 2.2 Client-Side Stockfish Engine (`frontend/src/lib/engine.ts`)
- **Engine Runtime:** Stockfish 19 compiled to WebAssembly / Web Worker (`stockfish.worker.js`).
- **Difficulty Ladder:** 8 calibrated skill tiers:
  | Level | Bot Name | Estimated Elo | Depth / Skill Level | Think Time |
  |:---:|---|:---:|:---:|:---:|
  | 1 | Novice | 800 | Skill Level 1 | 450 ms |
  | 2 | Casual | 1100 | Skill Level 3 | 450 ms |
  | 3 | Intermediate | 1400 | Skill Level 6 | 450 ms |
  | 4 | Advanced | 1700 | Skill Level 10 | 500 ms |
  | 5 | Expert | 2000 | Skill Level 14 | 600 ms |
  | 6 | Master | 2300 | Skill Level 18 | 800 ms |
  | 7 | Grandmaster | 2500 | Skill Level 20 | 1,000 ms |
  | 8 | Engine Max | 2700 | Full Depth 22 | 1,500 ms |

### 2.3 Interactive Features Verified
1. **Move Takeback (`takeBack()`):**
   - Reverts 2 plies in bot mode so the player can re-try the position on their own turn.
   - Clears engine search threads immediately.
2. **Dynamic Hint Engine (`askHint()`):**
   - Invokes Stockfish Level 8 asynchronously to generate the best move arrow highlighted in green overlay on the chessboard.
3. **Local State Persistence:**
   - Moves and board state are saved to browser `localStorage` (`gambit.offline`), enabling page refreshes without losing ongoing offline games.
4. **Pass and Play Mode:**
   - Allows two players to alternate moves on a shared physical tablet or desktop with optional board flipping.

---

## 3. Session Isolation & Competitive Database Boundaries

| Dimension | Online Matchmaking (`/play/:id`) | Guest Practice Mode (`/computer`) | Isolation Status |
|---|---|---|:---:|
| Engine Location | Cloudflare Container (`node:22`) | Client Browser Web Worker | **Completely Isolated** |
| Move Transport | WebSockets over Durable Object | Local React State (`moves[]`) | **Zero Network Egress** |
| Database Writes | `games` & `users` tables updated | None | **Zero Database Writes** |
| Redis Coordination | Active leases, `ch:user:*` pub/sub | None | **Zero Redis Footprint** |
| Rating Impact | Dynamic Elo rating deltas applied | None (`Unrated` indicator) | **Zero Rating Contamination** |
| Leaderboard Presence | Eligible registered accounts | Excluded | **Clean Competitive Ranking** |

---

## 4. Verification Conclusion

The Guest Practice Mode functions as designed:
- Visitors have instant access to rich, unconstrained chess practice.
- The competitive ladder and database infrastructure are insulated from practice activity.
- Zero server computing costs are incurred for practice games.
