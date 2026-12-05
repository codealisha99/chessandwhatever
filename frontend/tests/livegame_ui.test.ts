import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'
import { formatPlayerRating, formatRating, isProvisionalRating, provisionalTooltip } from '../src/lib/chess.ts'

test('formatRating and formatPlayerRating show UNRATED for 0 games and clean numeric ratings without "?" suffix', () => {
  // Brand-new guest (0 games) -> UNRATED
  assert.equal(formatPlayerRating({ rating: 1200, games: 0, isGuest: true, username: 'Guest_104921' }), 'UNRATED')
  // Guest payload without games count -> UNRATED (defensive fallback)
  assert.equal(formatPlayerRating({ rating: 1200, isGuest: true, username: 'Guest_104921' }), 'UNRATED')
  assert.equal(formatPlayerRating({ rating: 1200, username: 'Guest_999999' }), 'UNRATED')
  // Registered player with 0 games -> UNRATED
  assert.equal(formatPlayerRating({ rating: 1200, games: 0, isGuest: false, username: 'alice' }), 'UNRATED')

  // Provisional players (1..19 games) -> clean numeric rating (NO "?" suffix; ProvisionalBadge renders separate label)
  assert.equal(formatRating(1220, 1), '1220')
  assert.equal(formatPlayerRating({ rating: 1220, games: 1, isGuest: true, username: 'Guest_104921' }), '1220')
  assert.equal(formatPlayerRating({ rating: 1350, games: 12, isGuest: false, username: 'alice' }), '1350')
  assert.equal(isProvisionalRating(0), false)
  assert.equal(isProvisionalRating(1), true)
  assert.equal(isProvisionalRating(19), true)
  assert.equal(isProvisionalRating(20), false)
  assert.match(provisionalTooltip(1), /1 of 20 games/)

  // Established player (20+ games) -> numeric rating
  assert.equal(formatPlayerRating({ rating: 1580, games: 20, isGuest: false, username: 'alice' }), '1580')
  assert.equal(formatRating(1580, 20), '1580')
})

test('Profile renders ProvisionalBadge with singular/plural game count and no "?" suffix', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../src/pages/Profile.tsx'), 'utf8')
  assert.match(src, /<ProvisionalBadge games=\{user\.games\}/)
  assert.match(src, /user\.games === 1 \? 'game' : 'games'/)
})

test('LiveGame keeps turn-status-bar outside the chessboard and provides persistent Moves/Chat navigation', () => {
  const src = readFileSync(resolve(import.meta.dirname, '../src/pages/LiveGame.tsx'), 'utf8')

  // 1. Turn indicator must live in its own non-obstructive status bar outside <Board />
  assert.match(src, /data-testid="turn-status-bar"/)
  const barIdx = src.indexOf('data-testid="turn-status-bar"')
  const boardIdx = src.indexOf('<Board')
  assert.ok(barIdx > 0 && boardIdx > barIdx, 'turn-status-bar must be rendered outside and before <Board />')
  // Regression guard: no centered overlay covering chessboard pieces
  assert.equal(src.includes('top-1/2 flex -translate-y-1/2'), false, 'must not render centered overlay covering chessboard pieces')
  assert.equal(src.includes('Back to live position'), false, 'must not float Back to live button over bottom rank pieces')

  // 2. Chat <-> Moves navigation must provide both tabs and visible Back to Moves control
  assert.match(src, /id="tab-moves"/)
  assert.match(src, /id="tab-chat"/)
  assert.match(src, /Back to Moves/)
  assert.match(src, /unreadChat/)

  // 3. Both panels remain mounted via CSS visibility so switching never resets state or remounts
  assert.match(src, /id="panel-moves"[\s\S]*?className=\{chatOpen \? 'hidden' : 'flex/)
  assert.match(src, /id="panel-chat"[\s\S]*?className=\{chatOpen \? 'flex[\s\S]*?: 'hidden'\}/)
})

test('Landing page renders Choose Your Game cards (Play Online + Play with Computer) reusing /computer without modifying navbar', () => {
  const homeSrc = readFileSync(resolve(import.meta.dirname, '../src/pages/Home.tsx'), 'utf8')
  const chooserSrc = readFileSync(resolve(import.meta.dirname, '../src/pages/home/GameModeChooser.tsx'), 'utf8')
  const layoutSrc = readFileSync(resolve(import.meta.dirname, '../src/components/Layout.tsx'), 'utf8')

  assert.match(homeSrc, /<GameModeChooser/)
  assert.match(chooserSrc, /CHOOSE YOUR GAME/)
  assert.match(chooserSrc, /PLAY ONLINE/)
  assert.match(chooserSrc, /Challenge another player\./)
  assert.match(chooserSrc, /PLAY WITH COMPUTER/)
  assert.match(chooserSrc, /Challenge Stockfish anytime\./)
  assert.match(chooserSrc, /to="\/computer"/)
  assert.equal(chooserSrc.includes('new Engine'), false, 'GameModeChooser must reuse /computer, not instantiate Stockfish')
  assert.equal(layoutSrc.includes('Play with Computer'), false, 'Navbar and hamburger menu must remain untouched')
})
