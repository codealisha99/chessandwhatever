import { Chess } from 'chess.js'
import type { PlaybackMove } from './playback.ts'

export interface PgnExportInput {
  line: PlaybackMove[]
  whiteName: string
  blackName: string
  originalPgn?: string
  deviated: boolean
  event?: string
  date?: string
  resultTag?: '1-0' | '0-1' | '1/2-1/2' | '*'
}

export interface PgnExportResult {
  pgn: string
  filename: string
}

/** Sanitize a string for safe cross-platform PGN filenames. */
export function sanitizeFilenameSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[\\/:*?"<>|,\s]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
  return cleaned || 'player'
}

export function buildPgnFilename(whiteName: string, blackName: string, deviated = false): string {
  const base = `${sanitizeFilenameSegment(whiteName)}_vs_${sanitizeFilenameSegment(blackName)}`
  return deviated ? `${base}_analysis.pgn` : `${base}.pgn`
}

function inferResultTag(chess: Chess): '1-0' | '0-1' | '1/2-1/2' | '*' {
  if (chess.isCheckmate()) {
    return chess.turn() === 'w' ? '0-1' : '1-0'
  }
  if (chess.isDraw() || chess.isStalemate() || chess.isThreefoldRepetition() || chess.isInsufficientMaterial()) {
    return '1/2-1/2'
  }
  return '*'
}

/**
 * Pure PGN builder. Does not mutate `input.line` or any external state.
 * Preserves the server-generated PGN (including ratings, time control, termination)
 * for unmodified archived games, and generates a complete, valid, parseable PGN
 * with Seven Tag Roster headers for practice games or deviated analysis lines.
 */
export function buildPgnExport(input: PgnExportInput): PgnExportResult {
  const filename = buildPgnFilename(input.whiteName, input.blackName, input.deviated)
  if (input.originalPgn && !input.deviated) {
    return { pgn: input.originalPgn, filename }
  }

  const chess = new Chess()
  const utcDate = input.date ?? new Date().toISOString().slice(0, 10).replaceAll('-', '.')
  chess.setHeader('Event', input.event ?? (input.deviated ? 'Gambit Analysis Variation' : 'Gambit Analysis'))
  chess.setHeader('Site', 'Gambit')
  chess.setHeader('Date', utcDate)
  chess.setHeader('Round', '?')
  chess.setHeader('White', input.whiteName)
  chess.setHeader('Black', input.blackName)

  for (const m of input.line) {
    chess.move({ from: m.from, to: m.to, promotion: m.promotion })
  }

  const result = input.resultTag ?? inferResultTag(chess)
  chess.setHeader('Result', result)

  return { pgn: chess.pgn(), filename }
}

/**
 * Trigger a browser file download for a PGN string.
 * Returns `{ ok: true, filename }` on success or `{ ok: false, error }` on failure
 * so callers can always report user feedback instead of failing silently.
 */
export function triggerPgnDownload(
  pgn: string,
  filename: string,
): { ok: true; filename: string } | { ok: false; error: string } {
  try {
    if (!pgn.trim()) {
      return { ok: false, error: 'Nothing to download' }
    }
    const finalName = filename.endsWith('.pgn') ? filename : `${filename}.pgn`
    const blob = new Blob([pgn], { type: 'application/x-chess-pgn;charset=utf-8' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = finalName
    a.style.display = 'none'
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
    return { ok: true, filename: finalName }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Download failed' }
  }
}

/**
 * Copy plain text to the clipboard safely.
 * Handles missing Clipboard API, synchronous throws, and rejected promises
 * without throwing uncaught exceptions.
 */
export async function copyToClipboard(
  text: string,
  clipboard: Pick<Clipboard, 'writeText'> | undefined = typeof navigator !== 'undefined' ? navigator.clipboard : undefined,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!clipboard || typeof clipboard.writeText !== 'function') {
    return { ok: false, error: 'Clipboard unavailable' }
  }
  try {
    await clipboard.writeText(text)
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Clipboard access denied' }
  }
}
