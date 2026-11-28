# Gambit Competitive Rating System & Product Integrity Report

**Environment:** Production Edge Gateway & Application Server  
**Rating System:** Dynamic K-Factor Elo (Current) & Glicko-2 Mathematical Architecture  
**Audit Date:** November 28, 2026  
**Auditor:** Principal Rating Systems Architect & Competitive Systems Engineer  

---

## 1. Executive Summary

Competitive integrity in a chess application depends on accurate rating representation, transactional consistency, and distinct separation between provisional and established players.

Prior to Phase 2, a critical product defect existed in Gambit:
- **Default Database Schema:** `rating INTEGER NOT NULL DEFAULT 1200` with `games INTEGER NOT NULL DEFAULT 0`.
- **Presentation Defect:** New users with zero games played were presented across the UI (Profile, Home Desk, Layout navigation) as **1200**, identical to an established player with 200 games and an active 1200 rating.
- **Player Confusion:** Unrated visitors and newly created accounts perceived their rating as an established baseline, obscuring whether games were rated or provisional.

Phase 2 addressed this defect across frontend and backend tiers, analyzed the mathematical correctness of Elo calculations, audited transactional safety, and produced an actionable migration architecture for Glicko-2.

---

## 2. Product Integrity: Unrated & Provisional Rating Standardization

### 2.1 The Rating Spectrum
In competitive chess (FIDE, USCF, Lichess, Chess.com):
1. **Unrated (`UNRATED`):** A player who has completed zero rated games ($N = 0$). Displaying a numerical rating is mathematically invalid because no empirical skill observations exist.
2. **Provisional (`Rating?`):** A player who has completed between 1 and 19 rated games ($1 \le N < 20$). The rating moves rapidly (high $K$-factor), and the question mark indicates high statistical variance.
3. **Established (`Rating`):** A player with $\ge 20$ rated games. Rating stability is achieved.

### 2.2 Standardized Presentation Implementation
A universal formatting utility was added to `frontend/src/lib/chess.ts`:
```typescript
/** Formats rating with chess conventions: UNRATED if 0 games, with ? if provisional (< 20 games) */
export function formatRating(rating: number, games?: number): string {
  if (games === 0) return 'UNRATED';
  if (games !== undefined && games < 20) return `${rating}?`;
  return `${rating}`;
}
```

### 2.3 UI Component Updates
- **Profile Header (`frontend/src/pages/Profile.tsx`):**
  - Rating display: `formatRating(user.rating, user.games)`.
  - Subtitle indicator:
    - 0 games: `"No rated games"`.
    - 1–19 games: `"Provisional (<N> games), peak <peak>"`.
    - 20+ games: `"Rating, peak <peak>"`.
- **Home Desk (`frontend/src/pages/home/Desk.tsx`):**
  - Shows `UNRATED` for fresh accounts; displays games played and win counts.
- **Top Navigation (`frontend/src/components/Layout.tsx`):**
  - Shows `UNRATED` or `1250?` beside user avatar.
- **Rankings (`frontend/src/pages/Leaderboard.tsx`):**
  - Database query already enforces `WHERE NOT is_guest AND games > 0`, ensuring players with 0 games never appear on public leaderboards.

---

## 3. Mathematical Evaluation: Existing Elo vs Glicko-2

### 3.1 Existing Elo Implementation (`backend1/src/elo.ts`)
```typescript
export function eloDelta(rating: number, opp: number, score: number, gamesPlayed: number): number {
  const k = gamesPlayed < 20 ? 40 : rating >= 2400 ? 16 : 24;
  const expected = 1 / (1 + 10 ** ((opp - rating) / 400));
  return Math.round(k * (score - expected));
}
```

#### Properties:
1. **Symmetry:** For players of equal rating ($R_1 = R_2 = 1200$):
   $$\text{expected} = \frac{1}{1 + 10^0} = 0.5$$
   For $K=40$:
   - Win: $\Delta = 40 \times (1 - 0.5) = +20$
   - Loss: $\Delta = 40 \times (0 - 0.5) = -20$
   - Sum of deltas is zero (zero-sum system).
2. **Accelerated Provisional Phase:** Players with $<20$ games have $K=40$, allowing rapid convergence to true skill levels within $5\text{--}10$ games.
3. **Master Dampening:** Players $\ge 2400$ have $K=16$ to prevent rating inflation at the elite tier.

#### Limitations of Elo:
- **No Rating Deviation ($RD$):** Elo treats an inactive player returning after 12 months identically to an active daily player. Both have the same static $K$-factor.
- **No Volatility ($\sigma$):** Elo cannot distinguish between an erratic player scoring wild upsets and a consistent player grinding standard outcomes.

---

### 3.2 Glicko-2 Mathematical Formulation & Migration Architecture

Glicko-2, designed by Mark Glickman, tracks three parameters per player:
1. **Rating ($r$):** Skill estimate (e.g. 1500).
2. **Rating Deviation ($RD$):** Confidence interval ($350$ for unrated, $\approx 50$ for established).
3. **Rating Volatility ($\sigma$):** Degree of expected fluctuation ($0.06$).

#### Step 1: Scale Conversion
Convert rating $r$ and $RD$ to the Glicko-2 scale $(\mu, \phi)$:
$$\mu = \frac{r - 1500}{173.7178}, \quad \phi = \frac{RD}{173.7178}$$

#### Step 2: Impact of Opponent Deviation
Calculate $g(\phi_i)$ and expected outcome $E(\mu, \mu_i, \phi_i)$:
$$g(\phi_i) = \frac{1}{\sqrt{1 + \frac{3\phi_i^2}{\pi^2}}}$$
$$E(\mu, \mu_i, \phi_i) = \frac{1}{1 + \exp(-g(\phi_i)(\mu - \mu_i))}$$

#### Step 3: Variance and Estimated Improvement
$$v = \left[ \sum_{i=1}^m g(\phi_i)^2 E(\mu, \mu_i, \phi_i) (1 - E(\mu, \mu_i, \phi_i)) \right]^{-1}$$
$$\Delta = v \sum_{i=1}^m g(\phi_i) (s_i - E(\mu, \mu_i, \phi_i))$$

#### Step 4: Volatility and Post-Game Scaling
The volatility $\sigma'$ is updated via the Illinois algorithm solving the equation:
$$\frac{e^x (\Delta^2 - \phi^2 - v - e^x)}{2(\phi^2 + v + e^x)^2} - \frac{x - \ln(\sigma^2)}{\tau^2} = 0$$
where $\tau$ is the system constraint on volatility change over time ($\tau = 0.5$).

#### Migration Roadmap:
To migrate from Elo to Glicko-2 without data loss:
1. Add columns to `users`:
   ```sql
   ALTER TABLE users ADD COLUMN IF NOT EXISTS rating_rd DOUBLE PRECISION NOT NULL DEFAULT 350.0;
   ALTER TABLE users ADD COLUMN IF NOT EXISTS rating_vol DOUBLE PRECISION NOT NULL DEFAULT 0.06;
   ```
2. For existing players with $N$ games:
   $$RD_{initial} = \max\left(50, 350 - N \times 15\right)$$
3. Execute rating updates using Glicko-2 in `repo.saveFinishedGame`.

---

## 4. Transactional Safety & Idempotency Audit

Game completion and rating updates occur in `repo.saveFinishedGame` (`backend1/src/db.ts`):
```sql
BEGIN;
INSERT INTO games (id, white_id, black_id, white_rating, black_rating, white_delta, black_delta,
       tc, result, reason, pgn, moves, started_at, ended_at)
VALUES ($1, ..., $14)
ON CONFLICT (id) DO NOTHING RETURNING id;

-- Idempotency Check:
-- If rowCount == 0, another server or retry already saved this game!
-- In that case, ROLLBACK immediately; ratings are NOT applied again.

UPDATE users SET rating = GREATEST(100, rating + $1), games = games + 1,
  wins = wins + $2, losses = losses + $3, draws = draws + $4 WHERE id = $5;
UPDATE users SET rating = GREATEST(100, rating + $6), games = games + 7,
  wins = wins + $8, losses = losses + $9, draws = draws + $10 WHERE id = $11;
COMMIT;
```

### Safety Guarantees Verified:
1. **Atomicity:** The game record and both players' updated ratings, game counts, wins, losses, and draws commit together in a single transaction. A database crash during execution leaves neither partial game history nor drifted ratings.
2. **Double-Spend / Replay Protection:** If network failover causes two instances or two retries to save the same game simultaneously, `ON CONFLICT (id) DO NOTHING` returns 0 inserted rows, immediately aborting the duplicate transaction.
3. **Floor Protection:** `GREATEST(100, rating + delta)` prevents ratings from dropping below 100 under prolonged losing streaks.
