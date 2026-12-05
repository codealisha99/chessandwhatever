# Chess and Whatever (Gambit) — Player Journey Document

**Based on Verified Production System Audit & Hardened Implementation**  
**Production URL:** `https://gambit-mocha.vercel.app`  
**Edge API & WebSocket Gateway:** `https://chessandwhatever.codealisha99.workers.dev`  
**Verified Stack:** React + Vite SPA (Vercel) → Cloudflare Worker + Durable Object (`GameServer`) → Cloudflare Container (Node.js 24) + Redis 7 + Neon PostgreSQL (`users`, `sessions`, `active_games`, `games`)

---

## How to Read This Document

Every step across all nine player journeys breaks down four exact dimensions verified directly against the codebase:
1. **WHAT I DO** — The exact click, drag, keystroke, or browser action.
2. **WHAT I SEE** — The real UI copy, animations, sound effects, badges, modals, and URL changes.
3. **WHAT HAPPENS BEHIND THE SCENES** — Exact frontend React state, HTTP API calls, Cloudflare Worker/Container routing, Redis operations, PostgreSQL queries, and WebSocket frames.
4. **WHAT HAPPENS NEXT** — The immediate follow-up interaction and system transition.

> **Important Implementation Notes (Honest Scope Check):**
> - **All 9 requested journeys are supported** in the current production codebase.
> - **Computer / Practice games (`/computer`)** run **100% client-side** in a browser Web Worker (`Stockfish 19 lite WASM`), are **unrated**, and are persisted **only** in browser `localStorage` (`gambit.offline`) — **never** in Redis or PostgreSQL (even for registered accounts).
> - **Guest accounts** are created transparently on the first online multiplayer action (no sign-up modal blocks them), receive a real `1200` provisional rating (`UNRATED` until game 1 finishes, then `1200?` until 20 games), and are excluded from `/leaderboard` rankings.

---

## Journey 1: Guest Visitor Playing Against the Computer

> **Demo Goal:** Show instant, zero-login, offline-capable Stockfish 19 gameplay with hints, takebacks, and post-game analysis.

### Step 1 — Open the Website
1. **WHAT I DO:** Open a fresh Incognito/private browser window and navigate to `https://gambit-mocha.vercel.app`.
2. **WHAT I SEE:**
   - Top arcade navigation bar: **Chess and Whatever** comic logo, links (**Play**, **Practice**, **Watch**, **Rankings**), Settings gear icon, **Sign in**, and yellow **Create account** button. No connection status dot yet (no session exists).
   - Hero section: badge `Arcade Chess · Server-Timed · Free`, bold red/yellow comic headline **`MAKE YOUR MOVE.`**, intro copy explaining instant guest play, and an animated **Opera Game** replay board on the right.
   - Below the hero: the **ClockGrid** with 11 time controls grouped into **Bullet**, **Blitz**, **Rapid**, and **Classical**, plus live player/game counter text (e.g., `2 players online, 0 games in progress.`).
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Vercel serves the React SPA (`frontend/dist`).
   - `AuthProvider` checks `localStorage` (`tokenStore.get()`) → `null` → stays unauthenticated without creating a guest account yet.
   - `OnlineProvider` sees `!token || !user` → stays `'offline'` (zero WebSocket traffic opened).
   - `Home.tsx` calls `GET https://chessandwhatever.codealisha99.workers.dev/api/stats` (polled every `10s`) → Cloudflare Worker routes to Durable Object `GameServer` (`idFromName("main")`) → Container queries Redis `presence.onlineCount()`, `games.liveCount()`, `queue.waiting()` and cached Postgres totals.
4. **WHAT HAPPENS NEXT:** I decide to warm up against the computer before playing real opponents, so I click **Practice** in the top navigation bar.

### Step 2 — Open Practice Setup (`/computer`)
1. **WHAT I DO:** Click **Practice** in the top navbar (or scroll to the Engine Ladder section on `/` and click any bot card linking to `/computer?level=N`).
2. **WHAT I SEE:**
   - URL changes to `/computer` with a smooth page-entrance animation.
   - Headline **`Practice`** with subtitle: *"Unrated games against Stockfish, or against a friend on this screen. Take moves back, ask for a hint, and analyse afterwards."*
   - Mode tabs: **Against the computer** (active) and **Pass and play**.
   - Strength selector defaulting to Level **3** (**Knight** `~1100` — *"Plays sensible openings, then misses tactics."*) across 8 clickable levels (`1 Pawn ~400` through `8 Grandmaster 2800+`).
   - **Play as** buttons: **White** (selected), **Random**, **Black**, with a static preview chessboard on the right (`Stockfish 19, level 3`).
   - Red primary CTA button: **Start game**.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Lazy-loaded `Computer.tsx` checks `localStorage.getItem('gambit.offline')` → `null` → renders `SetupScreen`.
   - **Zero backend API, Worker, Redis, or PostgreSQL requests are made.** Still no guest account is created.
4. **WHAT HAPPENS NEXT:** I pick **Level 2 (Squire ~800)** (or keep Level 3), choose **White**, and click **Start game**.

### Step 3 — Start the Computer Game & Make My Opening Move
1. **WHAT I DO:** Click **Start game**, then drag or click-move White's king pawn from `e2` to `e4`.
2. **WHAT I SEE:**
   - Screen transitions to the interactive board: top `PlayerStrip` shows **`Stockfish, Squire`**; bottom `PlayerStrip` shows **`You`** (since I am not logged in).
   - Right sidebar displays **`Stockfish level 2`** (*"Squire, plays at about 800. Unrated."*), Flip board button, empty `MoveList`, and action buttons (**Takeback**, **Hint**, **Resign**).
   - When I move `e2→e4`: the piece glides into place, last-move squares highlight, the move sound plays (`playSound('move')`), `1. e4` appears in the move list, and the top strip shows a spinner with **`thinking`**.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `OfflineGame` mounts and spawns a browser Web Worker running `/engine/stockfish-19-lite-single.js` (Stockfish 19 lite WASM), sending `uci` and `isready`.
   - `localStorage.setItem('gambit.offline', ...)` saves the game state (`mode`, `level`, `color`, `moves`, `resigned`) after every move so refreshing the browser preserves the game locally.
   - Because `turn !== you`, `useEffect` calls `engine.bestMove(liveFen, level)` (sending `setoption name Skill Level value 2`, `position fen ...`, `go depth 2`).
   - An intentional `MIN_THINK_MS = 450 ms` floor ensures the engine reply feels natural rather than jarring.
   - **Zero network requests hit Cloudflare, Redis, or Neon PostgreSQL.**
4. **WHAT HAPPENS NEXT:** Stockfish replies on the board (~450 ms later), playing the move/capture sound and switching the active highlight back to **`You`**.

### Step 4 — Use Hint, Takeback, and Finish / Analyse
1. **WHAT I DO:** Click **Hint** to see a recommended move, play through to checkmate (or click **Resign**), and click **Analyse with Stockfish** in the result modal.
2. **WHAT I SEE:**
   - Clicking **Hint** renders a green translucent arrow (`rgb(127 191 106 / 0.85)`) on the board showing Stockfish Level 8's best move.
   - Clicking **Takeback** cancels any active engine search and rewinds 2 plies back to my turn.
   - When checkmate, draw, or resignation occurs: `'end'` sound plays and the **Game over** modal opens showing **`You won`**, **`Stockfish wins`**, or **`Draw`** with the reason (e.g., `by checkmate`), plus **New game** and **Analyse with Stockfish**.
   - Clicking **Analyse with Stockfish** navigates to `/analysis` with the full move list preloaded and live evaluation bar active.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `askHint()` runs `engine.bestMove(liveFen, BOT_LEVELS[7])` (Level 8 Grandmaster, `movetime 1500`) in the same local Web Worker.
   - `outcome(liveFen, resigned)` validates checkmate/stalemate/insufficient-material/threefold-repetition/fifty-move-rule locally via `chess.js`.
   - Clicking **New game** calls `localStorage.removeItem('gambit.offline')` and returns to `SetupScreen`.
   - Nothing is written to PostgreSQL; guest rating remains untouched.
4. **WHAT HAPPENS NEXT:** I return to **Play** (`/`) to play a real human opponent.

---

## Journey 2: Registered Visitor Playing Against the Computer

> **Demo Goal:** Show how a signed-in account behaves in `/computer` — and explicitly highlight what *is* vs. *is not* persisted server-side.

### Step 1 — Sign In & Navigate to Practice
1. **WHAT I DO:** Click **Sign in** in the header (navigate to `/login`), enter my registered username and password (or click **Continue with Google**), click **Sign in**, then click **Practice** in the navbar.
2. **WHAT I SEE:**
   - Top navbar now displays a green **`Connected`** status pill, my avatar + **username** + live rating (e.g., `1216?` or `UNRATED`), and a **Sign out** icon.
   - Clicking **Practice** opens `/computer` (identical setup UI to Journey 1).
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `POST /api/auth/login` verifies credentials against PostgreSQL `users` (`scrypt` hash), inserts a row into `sessions`, signs a 30-day JWT containing `{ uid, sid }`, and returns `{ token, user }`.
   - `AuthProvider` saves the JWT in `localStorage`.
   - `OnlineProvider` immediately requests `POST /api/auth/ticket` (single SQL JOIN `findUserWithSession`), receives a 256-bit single-use Redis ticket, and opens `WSS /ws?ticket=...` in the background (`Connected` green dot) so the user remains online across pages.
   - Navigating to `/computer` keeps the background WebSocket alive (pinging every `15s`) while Stockfish runs locally.
4. **WHAT HAPPENS NEXT:** I choose a Stockfish level (e.g., Level 4 **Bishop ~1400**), pick **White** or **Black**, and click **Start game**.

### Step 2 — Play & Finish Against Stockfish as a Registered User
1. **WHAT I DO:** Play moves against Stockfish until checkmate, draw, or resignation.
2. **WHAT I SEE:**
   - Unlike Journey 1 (which displayed `You`), my bottom `PlayerStrip` displays my **actual registered username** (e.g., `demo_alice`) while the opponent strip displays `Stockfish, Bishop`.
   - Moves, sounds, hints, takebacks, flip board, and the **Game over** modal work identically to Journey 1.
   - **No rating delta is shown** — the subtitle explicitly says `Unrated.`
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `Computer.tsx` reads `const playerName = user?.username ?? 'You'` purely for display and for passing `{ white, black }` metadata to `/analysis`.
   - **Explicit Implementation Boundary:** Computer games are **not** sent over WebSocket, **not** stored in PostgreSQL `games`, do **not** update ELO ratings, and do **not** appear in `Desk` ("Recent games") or `/u/<username>` profile history. They live only in `localStorage['gambit.offline']`.
4. **WHAT HAPPENS NEXT:** I click **Analyse with Stockfish** to review my game locally, or click **Play** to enter rated human matchmaking.

---

## Journey 3: Guest Visitor Finding a Multiplayer Opponent

> **Demo Goal:** Demonstrate zero-friction anonymous matchmaking — one click on any time control transparently creates a guest session, connects WebSocket, and queues without ever forcing sign-up.

### Step 1 — Click a Time Control While Logged Out
1. **WHAT I DO:** On the homepage (`https://gambit-mocha.vercel.app`) as a logged-out visitor, click the **`5 + 0`** tile under **Blitz** (or any of the 11 tiles: `1+0`, `2+1`, `3+0`, `3+2`, `5+0`, `5+3`, `10+0`, `10+5`, `15+10`, `30+0`, `30+20`).
2. **WHAT I SEE:**
   - Tiles briefly disable (`busy = true`) for ~300–600 ms while the guest session initializes.
   - Top navbar immediately transforms: **Sign in / Create account** is replaced by a pulsing yellow **`Connecting`** pill (turning green **`Connected`** ~200 ms later), an avatar, an auto-generated guest handle (e.g., `guest_a1b2c3`), and `UNRATED`.
   - On the homepage hero right column, the **Opera Game** board is replaced by the **Desk** rating card (`Your rating: UNRATED`, `0 games`, and the yellow notice: *"You're playing as a guest. The rankings list named accounts only. Create an account"*).
   - The clicked **`5 + 0`** tile flips into its active searching state: pulsing yellow **`SEARCHING...`** badge, live elapsed timer (`0:00`, `0:01`, …), and an **`X`** cancel icon.
   - Status line below the grid updates to: *"Looking for an opponent. Tap the clock again to stop."*
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `Home.tsx` `quickPlay('5+0')` sees `!user` → calls `AuthContext.ensureGuest()` (deduplicated via `guestPromiseRef` so rapid clicks never spawn duplicate accounts).
   - Frontend sends **CORS-simple** `POST /api/auth/guest` (no JSON body, no `Content-Type`, skipping the `OPTIONS` preflight round-trip!).
   - Cloudflare Worker forwards to Durable Object `GameServer` → Container `http.ts`:
     - Enforces distributed per-IP rate limit (`20/min` in Redis).
     - Inserts a new guest user (`is_guest = true`, `rating = 1200`, `guest_expires_at = now() + 7 days`) and a session row into Neon PostgreSQL.
     - Returns `{ token, user }`.
   - `AuthProvider` stores JWT in `localStorage`. `Home.tsx` sets `pending = { kind: 'queue', tc: '5+0' }`.
   - `OnlineProvider` detects the new `(token, user)` pair:
     1. Calls `POST /api/auth/ticket` (`Authorization: Bearer <jwt>`). Server checks distributed rate limits (`60/min` IP, `20/min` user), runs **1 indexed SQL JOIN** `repo.findUserWithSession(uid, sid)`, creates a 256-bit cryptographic ticket in Redis (`SET gambit:ticket:<tok> {userId,sessionId,user,issuedAt} PX 30000`), and returns `{ ticket }`.
     2. Opens `WSS /ws?ticket=<ticket>`. Server checks WS upgrade rate limits (`120/min` IP, `30/min` user), atomically consumes the ticket via Redis `GETDEL`, checks `revocation.isRevoked()` (**0 PostgreSQL queries** — `0.93 ms p50` live!), enforces connection caps (`5/user`, `100/IP`, `2000` total), and attaches the socket.
     3. Server sends `{ type: "hello", user, instance, queuedFor: null, room: null }`.
   - As soon as `status === 'online'`, `Home.tsx`'s effect flushes `{ type: "queue", tc: "5+0" }` over the WebSocket.
   - `GameManager.enqueue()` checks `redirectIfPlaying(userId)` (`false`), leaves any prior queue/room, and executes Redis Lua script `matchPop(gambit:queue:5+0, uid)`:
     - **If nobody is waiting:** pushes `uid` to `gambit:queue:5+0`, sets `gambit:uqueue:<uid> = "5+0"`, and sends `{ type: "lobby", queuedFor: "5+0", room: null }`.
     - **If an opponent is already waiting:** pops opponent atomically and proceeds immediately to Step 2!
4. **WHAT HAPPENS NEXT:** Either I wait in queue (and can tap `5+0` again to send `cancel_queue`, or tap another tile like `3+0` to switch queues cleanly without ghost matches), OR a second player clicks `5+0` and pairs with me.

### Step 2 — Match Found & Enter Live Game
1. **WHAT I DO:** Wait (no click needed once paired).
2. **WHAT I SEE:**
   - The `'start'` sound effect plays.
   - Browser automatically navigates from `/` to `/play/<gameId>`.
   - The live chessboard renders oriented to my assigned color (White or Black, chosen via `crypto.randomInt(2)`).
   - Both players' usernames, ratings (`1200` / `UNRATED`), and `5:00` clocks appear.
   - If I was assigned White, a floating dark pill appears centered over the board: **`Your move` / `Game aborts in 30s`**.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `GameManager.startGame(w, b, "5+0")` loads both `PlayerInfo` objects (cached 30s in `playerCache`), creates `new Game(...)`, claims Redis ownership lease (`SET gambit:owner:<gid> <instanceId> NX PX 15000`), **synchronously writes the initial snapshot (`version = 0`) to PostgreSQL `active_games`**, calls `game.start()` (arming the `30s` `firstMoveTimeoutMs` timer), and delivers `{ type: "game_state", game }` locally to both sockets + commits hot snapshot to Redis (`gambit:game:<gid>`, `gambit:ugame:<w>`, `gambit:ugame:<b>`, `gambit:live`).
   - `OnlineProvider` stores the game in `games[id]`, clears `queuedFor`, plays `'start'`, and runs `navigate('/play/' + game.id)`.
4. **WHAT HAPPENS NEXT:** The live game begins (detailed move-by-move in Journey 5).

---

## Journey 4: Registered Visitor Finding a Multiplayer Opponent

> **Demo Goal:** Show instant, pre-connected matchmaking for returning named accounts, plus private Friend Invite rooms and Rankings eligibility.

### Step 1 — Sign In (or Create Account)
1. **WHAT I DO:** Click **Sign in** (`/login`) or **Create account** (`/signup`), enter username + password (3–20 alphanumeric/underscore chars, password >= 6 chars) or click **Continue with Google**, and submit.
2. **WHAT I SEE:**
   - Redirected to `/`.
   - Top navbar immediately shows green **`Connected`** badge, avatar, username, and rating.
   - Right side of the hero renders **Desk**: large rating display, sparkline chart (if `> 1` game played), total games + W/D/L counts + last-10 color form bars, **Recent games** list (last 5 games), and link **Full history and rating chart** (`/u/<username>`). No guest warning banner appears.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Username/password uses `POST /api/auth/login` or `/api/auth/signup` (`scrypt` password hashing, Postgres `users` + `sessions`).
   - Google OAuth redirects via `/api/auth/google` → verifies Google ID token + CSRF `state`/`nonce` → issues single-use exchange code → `/auth/callback` exchanges it for the session JWT.
   - `OnlineProvider` connects WebSocket immediately on sign-in (single-JOIN `/api/auth/ticket` + zero-DB `GETDEL` WS upgrade).
   - `Desk.tsx` fetches `GET /api/users/<username>` to render history and sparkline.
4. **WHAT HAPPENS NEXT:** I either click a `ClockTile` for public matchmaking, OR use **Play a friend** below the grid.

### Step 2 — Queue Public Matchmaking OR Create a Private Friend Invite
1. **WHAT I DO:**
   - **Path A (Public Queue):** Click **`5 + 0`** (notice if another player is already waiting, the tile displays a pulsing red dot pill: **`1 waiting`**!).
   - **Path B (Private Friend Invite — great for controlled demos!):** Scroll to **Play a friend**, select time control and color (`White`, `Random`, `Black`), and click **Create invite link**, then copy and share `https://gambit-mocha.vercel.app/join/<6-char-code>`.
2. **WHAT I SEE:**
   - **Path A:** Instant `SEARCHING...` state (zero guest-creation delay because the WebSocket is already `online`!), or immediate transition to `/play/<gameId>` if an opponent was waiting.
   - **Path B:** Displays the shareable `/join/<CODE>` invite link with a **Copy** button and **Cancel** option. The instant the friend opens `/join/<CODE>`, both browsers jump straight into `/play/<gameId>`.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - **Path A:** Directly calls `ws.send({ type: "queue", tc: "5+0" })` → Redis `matchPop` → `startGame()` (same durable pipeline as Journey 3, skipping `POST /api/auth/guest` and WS handshake).
   - **Path B:** Sends `{ type: "create_room", tc, color }` → Redis `SET gambit:room:<CODE> ... NX PX 3600000`. When the friend visits `/join/<CODE>`, `Join.tsx` ensures the friend has a session (`ensureGuest()` if logged out) and sends `{ type: "join_room", code }` → atomic `GETDEL gambit:room:<CODE>` → `startGame()`.
4. **WHAT HAPPENS NEXT:** Both players land on `/play/<gameId>`, rated and persisted permanently to both profiles and `/leaderboard` (named accounts only).

---

## Journey 5: Two Players Playing Simultaneously in Separate Browsers

> **Demo Goal:** Show real-time synchronized gameplay across two side-by-side browsers (e.g., Chrome = White, Safari/Incognito = Black), server-authoritative clocks, durable move persistence, illegal-move protection, and live chat.

### Step 1 — Ply 1 (White Opens with `1. e4`)
1. **WHAT I DO (Browser A — White):** Drag or click-move the pawn from `e2` to `e4`.
2. **WHAT I SEE:**
   - **Browser A (White):** Move renders **immediately** (optimistic UI), `'move'` sound plays, `Your move / Game aborts in 30s` overlay disappears, `1. e4` appears in `MoveList`, and browser tab title changes from `Your move – Chess and Whatever` to `<white> v <black> – Chess and Whatever`.
   - **Browser B (Black):** Within ~300–400 ms on live production (WAN RTT + durable Neon commit), `e2→e4` appears on Black's board, `'move'` sound plays, Black's tab title switches to `Your move – Chess and Whatever`, and Black sees **`Your move` / `Game aborts in 30s`** centered over the board.
   - Notice: Neither player's main `5:00` clock is ticking yet — clocks begin ticking **after both players make their first move** (after ply 2).
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Browser A's `OnlineContext.move()` sends `{ type: "move", gameId, move: { from: "e2", to: "e4" } }`, patches local state optimistically, and starts a `4s` safety timer (`MOVE_CONFIRM_MS`) that requests `spectate` resync if confirmation is ever missed.
   - Server executes the **5-state durable move workflow** inside `GameManager.withGameLock(gameId)`:
     1. **Received:** Per-socket token bucket (`12 msg/s`), `maxPayload = 8 KiB`, strict schema parse (`parseClientMessage`).
     2. **Validated (`Game.stageMove`):** Verifies White's turn, validates `e2→e4` via `chess.js` (`0.40 ms p50` live), updates `fen`, increments `snapshot.version` (`0 → 1`), serializes snapshot once (`serializeSnapshot()`).
     3. **Durably Committed:** Synchronously upserts `active_games` in Neon PostgreSQL (`WHERE active_games.version < EXCLUDED.version`, `~150 ms p50` live). If DB fails after retry, `staged.rollback()` reverts the board and emits `move_rejected`.
     4. **Acknowledged (`staged.finalize`):** Resets `firstMoveTimeoutMs` for Black (`30s`).
     5. **Delivered (`GameManager.deliver`):** Directly writes `{ type: "move", gameId, ply: 1, move: { from: "e2", to: "e4", san: "e4" }, clocks, drawOfferFrom }` to both local WebSockets (zero Redis Pub/Sub loopback on single-instance deployments!) and pipelines Redis hot snapshot update (`0.48 ms p50`).
4. **WHAT HAPPENS NEXT:** Browser B plays Black's response (`1... e5`).

### Step 2 — Ply 2 (`1... e5`) Starts the Server Clocks & Enables Draw/Resign
1. **WHAT I DO (Browser B — Black):** Move `e7` to `e5`.
2. **WHAT I SEE (Both Browsers):**
   - `e7→e5` syncs across both screens with sound; the `30s` abort overlay is gone permanently.
   - **White's clock starts ticking down** (`5:00` → `4:59` → `4:58` …), highlighted as the active side.
   - The bottom action bar in the right sidebar automatically switches from the single **`Abort game`** button to **`Offer draw`** + **`Resign`**.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Same 5-state durable move pipeline (`version = 2`).
   - Because `moves.length >= 2`, `Game.ts` sets `clocks.ticking = "white"`, arms the server-side flag timer (`turnTimer`) for White's remaining `300,000 ms`, and broadcasts authoritative `clocks` so both clients tick smoothly locally from `clocksAt = performance.now()`.
4. **WHAT HAPPENS NEXT:** Players trade moves (and optionally send live chat messages or test illegal/capture/check moves).

### Step 3 — Captures, Checks, Material Count, Flip Board & In-Game Chat
1. **WHAT I DO:**
   - Play a capture or check (e.g., `2. Qh5 Nc6 3. Bc4`).
   - Click the **Chat** icon (speech bubble) in the sidebar header, type `"Good luck!"` (max `200` chars), and press Enter.
   - Optionally press **`F`** on the keyboard (or click Flip board).
2. **WHAT I SEE:**
   - Captured piece silhouettes and `+N` material advantage badges update on the `PlayerStrip`.
   - Checked king square lights up in red; `'capture'` / `'check'` / `'castle'` audio cues play automatically.
   - Chat switches the sidebar from `MoveList` to `Chat` (persisted per game in `sessionStorage`), displaying `"Good luck!"` instantaneously on both browsers.
   - Pressing `F` flips board orientation locally without affecting the opponent.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Chat sends `{ type: "chat", gameId, text: "Good luck!" }` → `Game.addChat()` appends `{ from: username, text, ts }` (capped at `50` messages), commits snapshot to Redis, and fans `{ type: "chat", gameId, line }` to both players and any spectators.
   - Any illegal move or out-of-turn move sent by a tampered client is rejected server-side with `move_rejected` + authoritative snapshot (`'illegal'` sound).
4. **WHAT HAPPENS NEXT:** Play continues until disconnect (Journeys 6–7) or a game ending (Journey 9).

---

## Journey 6: A Player Disconnecting During a Game

> **Demo Goal:** Demonstrate real-time opponent disconnect detection and the server-enforced 60-second abandonment grace countdown.

### Step 1 — Player A Drops Connection Mid-Game
1. **WHAT I DO (Browser A — White):** After at least 2 plies have been played, either:
   - Close Browser A's tab completely, **OR**
   - Toggle DevTools → Network → **Offline** (to demonstrate live client reconnection indicators).
2. **WHAT I SEE:**
   - **Browser A (if tab kept open & set Offline):**
     - Top navbar status pill switches from green **`Connected`** to pulsing yellow **`Connecting`**.
     - If Player A tries to move a piece while offline, a red comic toast pops at the bottom: **`Connection lost — reconnecting…`**.
     - After the second failed reconnect attempt, a red toast alerts: **`WebSocket connection failed. Real-time matchmaking is temporarily unavailable — retrying…`**.
   - **Browser B (Black — still online):**
     - Within ~1 second, a red/warning subtitle appears directly under White's username in the top `PlayerStrip`: **`Disconnected, forfeits in 60s`**, counting down smoothly every second (`59s`, `58s`, `57s`…).
     - Meanwhile, if it is White's turn, **White's game clock continues ticking down** normally!
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - When Player A's WebSocket closes, Cloudflare Worker terminates the upstream socket to the Container.
   - Container `ws.on("close")` decrements `totalSockets` and runs `GameManager.detach(ws, userId)`:
     - Removes socket from `sockets.get(userId)` (only proceeds if `set.size === 0` — i.e., no other open tab for that user!).
     - Removes `userId` from Redis `gambit:online:<instanceId>`, cleans up any stray queue/room entries.
     - Looks up `activeGameOf(userId)` → finds `gameId` → calls `route(gameId, userId, { type: "presence", connected: false })`.
   - `Game.setConnected(userId, false)` sets `connected.white = false`, sets `abandonAt.white = Date.now() + 60_000`, increments `version`, arms `abandonTimers.white` for `60,000 ms`, commits to Redis, and emits `{ type: "presence", gameId, color: "white", connected: false, abandonMs: 60000 }`.
   - Browser B's `OnlineContext` patches `game.connected.white = false` and `game.abandonAt.white = performance.now() + 60_000`. `LiveGame.tsx`'s `250 ms` `useNow` timer renders the live countdown.
   - **If Browser A stays disconnected for the full `60s`:** `abandonTimers.white` fires → if `< 2` plies, finishes as **`aborted`**; if `>= 2` plies, finishes as **`abandonment`** (Black wins, rated ELO updated and persisted to PostgreSQL!).
4. **WHAT HAPPENS NEXT:** Within the 60-second window, Player A restores connectivity or reopens the site (Journey 7).

---

## Journey 7: A Player Reconnecting to an Existing Game

> **Demo Goal:** Prove zero-data-loss automatic resynchronization — both on normal network/tab reconnect AND even if the backend container + Redis restarted while disconnected.

### Step 1 — Player A Reconnects (Network Restored, Tab Refreshed, or Reopened at `/`)
1. **WHAT I DO (Browser A — White):** Either:
   - Uncheck DevTools **Offline** (auto-reconnect kicks in automatically on backoff `500ms → 1s → 2s → 4s → 8s`), **OR**
   - Reopen a new tab to `https://gambit-mocha.vercel.app` (or directly to `/play/<gameId>`).
2. **WHAT I SEE:**
   - **Browser A (White):**
     - Top navbar status pill turns from **`Connecting`** back to green **`Connected`**.
     - Even if Browser A opened the homepage (`/`), it **automatically navigates straight back to `/play/<gameId>`** with the exact board position, all prior moves (including any move Black made while White was gone!), exact server-synchronized clocks, and preserved chat history.
     - *(Note: If Player A manually clicks the logo to visit `/` while their game is still active, **Desk** shows a bright yellow arcade banner: **`Game in progress — Against <Black>, 5 + 0 — Resume →`**.)*
   - **Browser B (Black):**
     - The **`Disconnected, forfeits in Xs`** notice disappears immediately from White's `PlayerStrip`.
     - If Black had played a move while White was disconnected, White now sees it immediately and clocks remain 100% synchronized.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `AuthProvider` validates the saved JWT (`GET /api/me` on fresh tab) → `OnlineProvider` fetches a fresh 256-bit single-use ticket (`POST /api/auth/ticket`) → upgrades `WSS /ws?ticket=...` (`0.93 ms p50` server-side, 0 DB queries).
   - `GameManager.attach()` sends `hello`, then looks up the player's active game:
     1. Checks Redis `activeGameOf(userId)` → `games.load(gid)`.
     2. **Hardened Crash-Recovery Fallback:** If the Cloudflare Container crashed/restarted and wiped embedded Redis while Player A was offline, `recoverActiveGamesFromDb()` (on boot) and `repo.findActiveGameForUser(userId)` (on reconnect) restore the exact game snapshot from Neon PostgreSQL `active_games` with **`0` lost moves** (`697.9 ms` verified full recovery!).
   - Server sends full `{ type: "game_state", game }` to Browser A, then calls `route(gid, userId, { type: "presence", connected: true })`.
   - `Game.setConnected(userId, true)` clears `abandonTimers.white`, sets `abandonAt.white = null`, and broadcasts `{ type: "presence", gameId, color: "white", connected: true, abandonMs: null }` to Browser B.
   - Browser A's `OnlineContext` receives `game_state` (`game.you && game.status === 'active'`) and auto-navigates to `/play/<gameId>`.
4. **WHAT HAPPENS NEXT:** Both players continue the game seamlessly without losing a single ply or second of clock accuracy.

---

## Journey 8: A Player Waiting in Matchmaking While Another Player Reconnects to an Existing Game

> **Demo Goal:** Verify queue isolation and anti-ghost-match guarantees — reconnecting players (even if they click a matchmaking tile) never disturb waiting players in the queue or spawn duplicate games.

### Step 1 — Player C Enters the `5+0` Queue While Game X (A vs. B) Is Active
1. **WHAT I DO (Browser C — Player C):** Open a third browser window (`https://gambit-mocha.vercel.app`) and click **`5 + 0`**.
2. **WHAT I SEE (Browser C):**
   - The **`5 + 0`** tile shows pulsing **`SEARCHING...`** with ticking search clock (`0:00`, `0:01`, …) and status `"Looking for an opponent. Tap the clock again to stop."`
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - Redis `gambit:queue:5+0` now holds `[Player C]`, and `gambit:uqueue:<C> = "5+0"`.
   - Meanwhile, Game X (`A vs. B`) is tracked in `gambit:game:<X>`, `gambit:ugame:<A> = X`, `gambit:ugame:<B> = X`, and PostgreSQL `active_games`.
4. **WHAT HAPPENS NEXT:** Player A disconnects from Game X and reconnects (and even attempts to queue `5+0`).

### Step 2 — Player A Reconnects (and Even Tries Clicking `5+0` on `/`)
1. **WHAT I DO:**
   - Browser A disconnects and reconnects (or navigates to `/` and clicks the **`5 + 0`** tile, which shows `1 waiting` because Player C is in queue!).
2. **WHAT I SEE:**
   - **Browser A:** Immediately snapped back into **`/play/<X>`** (Game X against Player B)! Player A is **not** paired with Player C and does **not** enter a second game.
   - **Browser B:** Sees Player A's disconnect countdown vanish and Game X resume uninterrupted.
   - **Browser C:** Remains calmly searching in **`5 + 0`** (`SEARCHING...`) — **zero flicker, zero false match, zero aborted ghost game!**
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - **On reconnect:** `GameManager.attach(ws, A)` restores Game X directly and never calls `queue.match()`.
   - **Even if Player A clicks `5+0`:** `GameManager.enqueue(A, "5+0")` executes `if (await this.redirectIfPlaying(A)) return;` on **line 1** — before `queue.leave` or `queue.match` is ever called! `redirectIfPlaying(A)` detects Game X (via Redis or Postgres `active_games`), re-sends `game_state` for Game X (causing Browser A to redirect to `/play/<X>`), and returns immediately.
   - **Double safety net:** Even if a stale entry ever existed in `gambit:queue:5+0`, `enqueue()` checks `await this.activeGameOf(opponent)` before calling `startGame()` and skips any player already in an active game.
4. **WHAT HAPPENS NEXT:** Player C continues waiting cleanly until a genuinely available **Player D** clicks `5+0` (or Player C taps `5+0` again to cancel the search).

---

## Journey 9: Finishing a Game Through Checkmate (or Any Supported Ending)

> **Demo Goal:** Show the complete end-of-game experience: checkmate/resign/draw/timeout handling, instant rating delta calculation, ACID PostgreSQL persistence, PGN download, rematch with color swap, and Stockfish post-game analysis.

### All Supported Endings in Chess and Whatever
| Ending Type | How Triggered | Rated? | Stored in Postgres `games`? | Modal Headline / Subtitle |
|---|---|---|---|---|
| **Checkmate** | Delivering mate on board (e.g., Scholar's Mate `4. Qxf7#`) | Yes | Yes | `You won` / `You lost` · `by checkmate` |
| **Resignation** | Click **Resign** → **Confirm resign** (within 3s) after `>= 2` plies | Yes | Yes | `You won` / `You lost` · `by resignation` |
| **Timeout** | Server `turnTimer` reaches `0` (if opponent has mating material) | Yes | Yes | `You won` / `You lost` · `on time` |
| **Timeout vs Insufficient Material** | Server `turnTimer` reaches `0` against lone king/insufficient material | Yes | Yes | `Draw` · `— time out vs insufficient material` |
| **Abandonment** | Disconnected player stays offline for `60s` after `>= 2` plies | Yes | Yes | `You won` / `You lost` · `by abandonment` |
| **Draw by Agreement** | Click **Offer draw** → opponent clicks **Accept** on yellow banner | Yes | Yes | `Draw` · `by agreement` |
| **Stalemate / Insufficient Material / Threefold Repetition / 50-Move Rule** | Detected automatically by server-side `chess.js` on move | Yes | Yes | `Draw` · `by stalemate` / `by insufficient material` / `by threefold repetition` / `by the fifty-move rule` |
| **Abort** | Click **Abort game** (`< 2` plies), resign `< 2` plies, or 30s first-move timeout | **No** | **No** (deleted from `active_games`) | `Game aborted` · `No rating change` |

### Step 1 — Deliver Checkmate (e.g., `4. Qxf7#`)
1. **WHAT I DO (Browser A — White):** Play the checkmating move (`Qf3→f7#`).
2. **WHAT I SEE (Both Browsers):**
   - Piece lands on `f7`, Black's king highlights in check, `'check'` + `'end'` sounds play, both clocks freeze immediately, and `MoveList` appends footer: `1–0, white wins by checkmate`.
   - The **Game over** comic modal pops up on both screens:
     - **Browser A:** Green headline **`You won`**, subtitle **`by checkmate`**.
     - **Browser B:** Red headline **`You lost`**, subtitle **`by checkmate`**.
     - Two bold rating cards showing both usernames, their **updated ELO ratings**, and signed deltas (e.g., `+20` green for White, `-20` red for Black).
     - Action buttons: primary **`Rematch`**, **`New 5+0`**, **`Analyse`**, and **`Download PGN`**.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `Game.stageMove()` validates `Qxf7#`, sees `this.chess.isCheckmate() === true`, commits final `active_games` state, and `staged.finalize()` calls `Game.finish("white", "checkmate")`:
     - Freezes active clock, clears `turnTimer` & `abandonTimers`, sets `status = "finished"`, increments `version`.
     - Computes symmetric ELO deltas (`eloDelta` — higher K-factor for provisional accounts `< 20` games).
     - Builds complete PGN with Seven Tag Roster + `Result` + `Termination` headers.
     - Emits `{ type: "game_over", gameId, result, clocks, pgn }` directly to both sockets + commits finished snapshot to Redis (TTL `15 min`, clears `gambit:ugame:<w>` and `gambit:ugame:<b>`, removes from `gambit:live`).
   - `GameManager.onFinished(game)`:
     - Immediately records `game.id` in `recentlyFinished` (preventing any WAN DB fallback resurrection if a player clicks **New 5+0** within `< 155 ms`).
     - Clears both players from `playerCache` so updated ratings load cleanly.
     - Runs idempotent ACID transaction `repo.saveFinishedGame(record)` in Neon PostgreSQL:
       1. `INSERT INTO games (...) ON CONFLICT (id) DO NOTHING`
       2. Updates `users.rating`, `games`, `wins`, `losses`, `draws` for both players
       3. `DELETE FROM active_games WHERE id = $1`
     - Invalidates Redis stats & leaderboard cache (`cache.invalidateStatsAndLeaderboard()`). *(If Neon is temporarily unreachable after retries, enqueues the record into Redis DLQ `gambit:dlq:games` to flush automatically on recovery.)*
     - Schedules in-memory eviction after `10 minutes` (`finishedGameTtlMs`) so rematch offers remain live.
4. **WHAT HAPPENS NEXT:** Players can click **Rematch**, **Download PGN**, **New 5+0**, or **Analyse**.

### Step 2 — Post-Game Actions (Download PGN, Analyse, or Rematch)
1. **WHAT I DO:**
   - Click **Download PGN** → saves `<White>_vs_<Black>.pgn` with yellow confirmation toast.
   - Click **Analyse** → navigates to `/game/<gameId>` (loads archived game from `GET /api/games/<id>` in PostgreSQL with full Stockfish 19 eval bar, move-by-move playback, and interactive variation exploration).
   - **OR** Click **Rematch** → sends `{ type: "rematch_offer", gameId }`. Opponent hears `'notify'` chime and sees **`Accept rematch`** (or **`Rematch? [Accept] [Decline]`** in sidebar). Clicking **Accept** immediately launches a **brand-new rated game with colors swapped**!
2. **WHAT I SEE:** Instant feedback for each action — PGN download toast, rich `/game/:id` analysis board, or instant transition into `/play/<newGameId>` with swapped White/Black pieces.
3. **WHAT HAPPENS BEHIND THE SCENES:**
   - `rematch` checks `activeGameOf` for both players, swaps `[game.blackId, game.whiteId]`, and calls `startGame(...)` with full durable `active_games` commit.
   - `Analyse` fetches `GET /api/games/<id>` from Neon PostgreSQL and spawns local Stockfish 19 WASM for move-by-move evaluation.
4. **WHAT HAPPENS NEXT:** The player's updated rating, W/D/L counters, sparkline chart, and game record appear immediately on `/` (`Desk`), `/u/<username>`, and `/leaderboard` (for registered accounts).

---

## Recommended 5-Minute Live Product Demonstration

This tightly choreographed **5-minute script** showcases every strength of Chess and Whatever — comic-arcade UX, zero-login guest play, local Stockfish 19, real-time server-timed multiplayer, disconnect/reconnect durability, queue isolation, ELO persistence, and live production telemetry — **with zero awkward waiting or accidental queue collisions**.

### Pre-Demo Preparation Checklist (5 Minutes Before Recording)

| Window / Tab | Browser Profile | Account State | Starting URL | Role in Demo |
|---|---|---|---|---|
| **Window 1 (Left Half of Screen)** | Regular Chrome Profile | **Pre-logged in** as registered account `demo_alice` (with 1–2 prior games so Desk shows a rating sparkline + recent history) | `https://gambit-mocha.vercel.app` | Primary presenter view (Registered White player) |
| **Window 2 (Right Half of Screen)** | Chrome Incognito Window | **Logged out** (fresh cookies/localStorage — **no** prior session!) | `https://gambit-mocha.vercel.app` | First-time Guest visitor (Black player) |
| **Window 3 (Minimized / Ready to Pull Up)** | Second Browser (Safari or Firefox Private) | **Logged out** (or second guest) | `https://gambit-mocha.vercel.app` | Queue-isolation player (`Player C`) + optional live `/api/metrics` tab |
| **Bonus Tab (in Window 1)** | Regular Chrome | — | `https://chessandwhatever.codealisha99.workers.dev/api/health` and `/api/metrics` | Optional 20-second engineering credibility reveal |

- **Audio:** Enable system audio (at modest volume) so the move, capture, check, game-start, and game-over sounds are audible!
- **Settings Pre-Check:** Keep default comic board theme & `Confirm resign: ON`.
- **Game Mode Choice:** Use **Blitz `5 + 0`** (or **`3 + 2`** if you want to highlight increment). Using `5 + 0` gives generous clock headroom during the disconnect/reconnect showcase.
- **Prepared Move Script (Scholar's Mate — fast, dramatic, 4 moves!):**
  - `1. e4 e5` (starts clocks, unlocks Draw/Resign)
  - `2. Qh5 Nc6` (disconnect/reconnect demo happens right here!)
  - `3. Bc4 Nf6` (shows live chat + threat)
  - `4. Qxf7#` (instant checkmate, sound, modal, ELO delta, PGN, Analysis!)
- **Safety Tip Against Random Live Visitors:** If someone on the public internet happens to be waiting in `5+0` (`1 waiting` pill appears), either pick an empty tile like **`10 + 5`** (`Rapid`) or use **Play a friend** (`/join/<CODE>`) for Window 1 ↔ Window 2!

---

### Minute-by-Minute 5-Minute Live Demo Script

#### **0:00 – 0:45 | First Impression & Zero-Login Stockfish Practice (Window 2 — Guest)**
- Start full-screen on **Window 2 (Incognito)**. Highlight the comic-arcade identity (`MAKE YOUR MOVE.`, live Opera Game replay, 11 clock tiles, live player count).
- Click **Practice** (`/computer`), pick **Level 2 Squire (`~800`)**, click **Start game**, play `1. e4`, point out Stockfish's smooth `thinking` indicator and response, click **Hint** (green arrow appears), and explain: *"Runs 100% locally in Stockfish 19 WebAssembly — zero login, zero server cost."*
- Click **Play** to return to `/`.

#### **0:45 – 1:35 | Side-by-Side: Guest vs. Registered Matchmaking (Windows 1 & 2)**
- Arrange **Window 1 (`demo_alice`)** on the left and **Window 2 (Guest)** on the right.
- Point out **Window 1's Desk** (rating, sparkline, recent games, green `Connected` dot) vs. **Window 2** (not signed in at all).
- Click **`5 + 0`** in **Window 2 (Guest)** first: watch the header transform in `< 1s` (`guest_...`, green `Connected` dot, pulsing **`SEARCHING...`** tile), and watch **`1 waiting`** appear on Window 1's `5 + 0` tile!
- Click **`5 + 0`** in **Window 1 (`demo_alice`)**: both browsers chime and jump straight into `/play/<gameId>`. *(Note which window got White and Black — swap roles in the Scholar's Mate script if Guest got White!)*

#### **1:35 – 2:30 | Real-Time Synchronized Play, Clocks & Chat (Windows 1 & 2)**
- Point out the **`Your move / Game aborts in 30s`** overlay on ply 1.
- Play `1. e4` then `1... e5`: show instant optimistic move + sub-second sync across both screens, clocks beginning to tick, and `Abort game` switching to `Offer draw` + `Resign`.
- Play `2. Qh5 Nc6`. Open the **Chat** icon in Window 1, type `"Nice move!"`, hit Enter — show it appear instantly in Window 2.

#### **2:30 – 3:40 | Disconnect, Queue Isolation & Zero-Loss Reconnect (Windows 1, 2 & 3)**
- Pull up **Window 3 (Player C)** briefly and click **`5 + 0`** so Player C enters **`SEARCHING...`**.
- Now **close Window 2's tab** (or toggle DevTools Offline) mid-game!
  - Point to **Window 1**: immediately shows **`Disconnected, forfeits in 60s`** ticking down live on the opponent's strip.
- Open a new tab in Window 2 back to `https://gambit-mocha.vercel.app` (or toggle Offline back off):
  - Window 2 **automatically snaps straight back into `/play/<gameId>`** with exact moves, clocks, and chat — zero moves lost (backed durably by PostgreSQL `active_games`!).
  - **Window 1's** `Disconnected, forfeits in Xs` warning vanishes immediately.
  - Glance at **Window 3**: Player C is **still cleanly searching** in `5 + 0`, proving reconnecting players never hijack matchmaking or spawn ghost games. Cancel Player C's queue and minimize Window 3.

#### **3:40 – 4:35 | Checkmate, Rating Update, PGN & Stockfish Analysis (Windows 1 & 2)**
- Play `3. Bc4 Nf6`, then deliver **`4. Qxf7#`**!
- Let the checkmate sound and **Game over** modal shine on both screens: **`You won` / `by checkmate`** vs. **`You lost`**, updated ELO ratings + green/red deltas, **Rematch**, **New 5+0**, **Analyse**, and **Download PGN**.
- Click **Download PGN** (toast confirms file download), then click **Analyse** in Window 1 (`/game/<gameId>`) to show the archived game fetched from Neon PostgreSQL with live Stockfish 19 evaluation bar and move replay.

#### **4:35 – 5:00 | Production Architecture & Live Telemetry Closer (Bonus Tab)**
- Switch to the pre-opened `/api/health` and `/api/metrics` tab on `chessandwhatever.codealisha99.workers.dev`:
  - Show `dependencies: { redis: true, postgres: true, ready: true }` and live counters (`games_started_total`, `games_finished_total`, `moves_accepted_total`, `moves_failed_persist_total: 0`, `ws_upgrade_ms p50 < 2 ms`).
- Close with the one-line takeaway: *"Instant guest play, Stockfish 19 in the browser, server-timed multiplayer with durable PostgreSQL move persistence, automatic crash & disconnect recovery, and live production observability."*
