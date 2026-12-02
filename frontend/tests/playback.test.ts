import assert from 'node:assert/strict'
import test from 'node:test'
import { replay, START_FEN } from '../src/lib/chess.ts'
import {
  createPlaybackState,
  derivePosition,
  hasDeviated,
  playbackReducer,
  type PlaybackMove,
} from '../src/lib/playback.ts'

const SCHOLARS_MATE: PlaybackMove[] = [
  { from: 'e2', to: 'e4' },
  { from: 'e7', to: 'e5' },
  { from: 'd1', to: 'h5' },
  { from: 'b8', to: 'c6' },
  { from: 'f1', to: 'c4' },
  { from: 'g8', to: 'f6' },
  { from: 'h5', to: 'f7' },
]

test('playback advances move-by-move from start and finishes at final position', () => {
  const plies = replay(SCHOLARS_MATE)
  let state = createPlaybackState(SCHOLARS_MATE)
  assert.equal(state.cursor, 6)
  assert.equal(state.playing, false)

  // Clicking Play from the final move resets to initial position (-1) and starts playing
  state = playbackReducer(state, { type: 'TOGGLE_PLAY' })
  assert.equal(state.cursor, -1)
  assert.equal(state.playing, true)
  assert.equal(derivePosition(plies, state.cursor).fen, START_FEN)
  assert.equal(derivePosition(plies, state.cursor).moveLabel, 'Start')

  // Tick through every move in exact order
  for (let i = 0; i < plies.length; i++) {
    state = playbackReducer(state, { type: 'TICK' })
    const pos = derivePosition(plies, state.cursor)
    assert.equal(pos.cursor, i)
    assert.equal(pos.fen, plies[i]!.fen)
    assert.equal(pos.lastMove?.san, plies[i]!.san)
    assert.equal(state.playing, i < plies.length - 1)
  }

  // Final playback stops at final position and never overshoots on extra ticks
  assert.equal(state.playing, false)
  assert.equal(state.cursor, plies.length - 1)
  const afterExtraTick = playbackReducer(state, { type: 'TICK' })
  assert.equal(afterExtraTick.cursor, plies.length - 1)
  assert.equal(derivePosition(plies, afterExtraTick.cursor).fen, plies[plies.length - 1]!.fen)
})

test('pause and resume preserve exact playback position', () => {
  const plies = replay(SCHOLARS_MATE)
  let state = playbackReducer(createPlaybackState(SCHOLARS_MATE), { type: 'PLAY' })
  state = playbackReducer(state, { type: 'TICK' }) // ply 0 (e4)
  state = playbackReducer(state, { type: 'TICK' }) // ply 1 (e5)
  state = playbackReducer(state, { type: 'TICK' }) // ply 2 (Qh5)
  assert.equal(state.cursor, 2)
  assert.equal(state.playing, true)

  // Pause preserves cursor 2
  state = playbackReducer(state, { type: 'TOGGLE_PLAY' })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, 2)
  assert.equal(derivePosition(plies, state.cursor).fen, plies[2]!.fen)

  // Ticks while paused are ignored
  state = playbackReducer(state, { type: 'TICK' })
  assert.equal(state.cursor, 2)

  // Resume continues from ply 2 -> ply 3 (Nc6)
  state = playbackReducer(state, { type: 'TOGGLE_PLAY' })
  assert.equal(state.playing, true)
  assert.equal(state.cursor, 2)
  state = playbackReducer(state, { type: 'TICK' })
  assert.equal(state.cursor, 3)
  assert.equal(derivePosition(plies, state.cursor).fen, plies[3]!.fen)
})

test('previous, next, restart, and manual jump synchronize position and pause playback', () => {
  const plies = replay(SCHOLARS_MATE)
  let state = playbackReducer(createPlaybackState(SCHOLARS_MATE), { type: 'PLAY' })
  state = playbackReducer(state, { type: 'TICK' }) // 0
  state = playbackReducer(state, { type: 'TICK' }) // 1
  state = playbackReducer(state, { type: 'TICK' }) // 2

  // Previous pauses and moves to 1
  state = playbackReducer(state, { type: 'STEP', delta: -1 })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, 1)
  assert.equal(derivePosition(plies, state.cursor).fen, plies[1]!.fen)

  // Next moves to 2
  state = playbackReducer(state, { type: 'STEP', delta: 1 })
  assert.equal(state.cursor, 2)
  assert.equal(derivePosition(plies, state.cursor).fen, plies[2]!.fen)

  // Manual jump to ply 5
  state = playbackReducer(state, { type: 'JUMP', ply: 5 })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, 5)
  assert.equal(derivePosition(plies, state.cursor).fen, plies[5]!.fen)

  // Restart returns to initial position (-1)
  state = playbackReducer(state, { type: 'RESTART' })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, -1)
  assert.equal(derivePosition(plies, state.cursor).fen, START_FEN)
})

test('rapid consecutive ticks never skip, reorder, or fall back to START_FEN', () => {
  const plies = replay(SCHOLARS_MATE)
  let state = playbackReducer(createPlaybackState(SCHOLARS_MATE), { type: 'PLAY' })
  const visited: number[] = []
  for (let i = 0; i < 50; i++) {
    state = playbackReducer(state, { type: 'TICK' })
    visited.push(state.cursor)
  }
  // Strictly ordered 0..6, then stays clamped at 6
  assert.deepEqual(visited.slice(0, plies.length), [0, 1, 2, 3, 4, 5, 6])
  assert.ok(visited.slice(plies.length).every((c) => c === 6))
  assert.equal(derivePosition(plies, state.cursor).fen, plies[6]!.fen)
})

test('applying a board move pauses playback, branches line safely, and detects deviation', () => {
  let state = playbackReducer(createPlaybackState(SCHOLARS_MATE), { type: 'JUMP', ply: 1 })
  state = playbackReducer(state, { type: 'PLAY' })
  assert.equal(state.playing, true)

  // Play 2. Nf3 instead of 2. Qh5
  state = playbackReducer(state, { type: 'APPLY_MOVE', move: { from: 'g1', to: 'f3' } })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, 2)
  assert.equal(state.line.length, 3)
  assert.equal(hasDeviated(state.line, SCHOLARS_MATE), true)

  // Resetting line restores original game at final position
  state = playbackReducer(state, { type: 'RESET_LINE', original: SCHOLARS_MATE })
  assert.equal(state.playing, false)
  assert.equal(state.cursor, 6)
  assert.equal(hasDeviated(state.line, SCHOLARS_MATE), false)
})
