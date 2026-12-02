import { replay, START_FEN, type Ply } from './chess.ts'

export interface PlaybackMove {
  from: string
  to: string
  promotion?: 'q' | 'r' | 'b' | 'n'
}

export interface PlaybackState {
  line: PlaybackMove[]
  /** -1 = initial starting position; 0..plies.length - 1 = after that ply */
  cursor: number
  playing: boolean
}

export type PlaybackAction =
  | { type: 'TOGGLE_PLAY' }
  | { type: 'PLAY' }
  | { type: 'PAUSE' }
  | { type: 'TICK' }
  | { type: 'JUMP'; ply: number }
  | { type: 'STEP'; delta: -1 | 1 }
  | { type: 'RESTART' }
  | { type: 'APPLY_MOVE'; move: PlaybackMove }
  | { type: 'RESET_LINE'; original: PlaybackMove[] }

export function clampCursor(ply: number, plyCount: number): number {
  if (plyCount <= 0) return -1
  return Math.max(-1, Math.min(plyCount - 1, ply))
}

export function createPlaybackState(original: PlaybackMove[]): PlaybackState {
  const plies = replay(original)
  return {
    line: original.slice(0, plies.length),
    cursor: plies.length - 1,
    playing: false,
  }
}

/**
 * Single-source-of-truth reducer for analysis playback.
 * Every state transition atomically updates line, clamped cursor, and playing flag
 * so manual controls, board moves, and rapid autoplay ticks can never desynchronize.
 */
export function playbackReducer(state: PlaybackState, action: PlaybackAction): PlaybackState {
  const maxCursor = state.line.length - 1
  const current = clampCursor(state.cursor, state.line.length)

  switch (action.type) {
    case 'TOGGLE_PLAY': {
      if (state.playing) {
        return { ...state, cursor: current, playing: false }
      }
      if (state.line.length === 0) {
        return { ...state, cursor: -1, playing: false }
      }
      const startCursor = current >= maxCursor ? -1 : current
      return { ...state, cursor: startCursor, playing: true }
    }

    case 'PLAY': {
      if (state.line.length === 0) {
        return { ...state, cursor: -1, playing: false }
      }
      const startCursor = current >= maxCursor ? -1 : current
      return { ...state, cursor: startCursor, playing: true }
    }

    case 'PAUSE': {
      return state.playing ? { ...state, cursor: current, playing: false } : state
    }

    case 'TICK': {
      if (!state.playing) return state
      if (current >= maxCursor) {
        return { ...state, cursor: maxCursor, playing: false }
      }
      const next = current + 1
      return {
        ...state,
        cursor: next,
        playing: next < maxCursor,
      }
    }

    case 'JUMP': {
      return {
        ...state,
        cursor: clampCursor(action.ply, state.line.length),
        playing: false,
      }
    }

    case 'STEP': {
      return {
        ...state,
        cursor: clampCursor(current + action.delta, state.line.length),
        playing: false,
      }
    }

    case 'RESTART': {
      return {
        ...state,
        cursor: -1,
        playing: false,
      }
    }

    case 'APPLY_MOVE': {
      const m = action.move
      const nextExisting = state.line[current + 1]
      const matchesExisting =
        nextExisting &&
        nextExisting.from === m.from &&
        nextExisting.to === m.to &&
        (nextExisting.promotion ?? undefined) === (m.promotion ?? undefined)

      const nextLine = matchesExisting ? state.line : [...state.line.slice(0, current + 1), m]
      return {
        line: nextLine,
        cursor: current + 1,
        playing: false,
      }
    }

    case 'RESET_LINE': {
      const validCount = replay(action.original).length
      return {
        line: action.original.slice(0, validCount),
        cursor: validCount - 1,
        playing: false,
      }
    }
  }
}

export function derivePosition(plies: Ply[], cursor: number): {
  cursor: number
  fen: string
  lastMove: Ply | null
  moveLabel: string
} {
  const safeCursor = clampCursor(cursor, plies.length)
  const active = safeCursor >= 0 ? (plies[safeCursor] ?? null) : null
  const fen = active?.fen ?? START_FEN
  const moveLabel = active
    ? `${Math.floor(safeCursor / 2) + 1}${safeCursor % 2 === 0 ? '.' : '…'} ${active.san}`
    : 'Start'
  return { cursor: safeCursor, fen, lastMove: active, moveLabel }
}

export function hasDeviated(line: PlaybackMove[], original: PlaybackMove[]): boolean {
  if (line.length !== original.length) return true
  for (let i = 0; i < line.length; i++) {
    const a = line[i]!
    const b = original[i]!
    if (a.from !== b.from || a.to !== b.to || (a.promotion ?? undefined) !== (b.promotion ?? undefined)) {
      return true
    }
  }
  return false
}
