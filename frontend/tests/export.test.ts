import assert from 'node:assert/strict'
import test from 'node:test'
import { Chess } from 'chess.js'
import { buildPgnExport, buildPgnFilename, copyToClipboard } from '../src/lib/export.ts'
import type { PlaybackMove } from '../src/lib/playback.ts'

const SCHOLARS_MATE: PlaybackMove[] = [
  { from: 'e2', to: 'e4' },
  { from: 'e7', to: 'e5' },
  { from: 'd1', to: 'h5' },
  { from: 'b8', to: 'c6' },
  { from: 'f1', to: 'c4' },
  { from: 'g8', to: 'f6' },
  { from: 'h5', to: 'f7' },
]

const SERVER_PGN = [
  '[Event "Rated 5+0 game"]',
  '[Site "Gambit"]',
  '[Date "2026.12.02"]',
  '[White "Alice"]',
  '[Black "Bob"]',
  '[WhiteElo "1500"]',
  '[BlackElo "1480"]',
  '[TimeControl "300+0"]',
  '[Result "1-0"]',
  '[Termination "checkmate"]',
  '',
  '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0',
].join('\n')

test('buildPgnExport preserves server PGN and metadata for unmodified archived games', () => {
  const snapshot = structuredClone(SCHOLARS_MATE)
  const { pgn, filename } = buildPgnExport({
    line: SCHOLARS_MATE,
    whiteName: 'Alice',
    blackName: 'Bob',
    originalPgn: SERVER_PGN,
    deviated: false,
  })

  assert.equal(pgn, SERVER_PGN)
  assert.equal(filename, 'Alice_vs_Bob.pgn')
  assert.deepEqual(SCHOLARS_MATE, snapshot, 'Export must not mutate game move array')

  const parsed = new Chess()
  parsed.loadPgn(pgn)
  assert.deepEqual(parsed.history(), ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'])
  assert.equal(parsed.header().White, 'Alice')
  assert.equal(parsed.header().Black, 'Bob')
  assert.equal(parsed.header().Result, '1-0')
})

test('buildPgnExport generates complete parseable PGN with Seven Tag Roster for practice/analysis games', () => {
  const { pgn, filename } = buildPgnExport({
    line: SCHOLARS_MATE,
    whiteName: 'You',
    blackName: 'Stockfish, Knight',
    deviated: false,
    date: '2026.12.02',
  })

  assert.equal(filename, 'You_vs_Stockfish_Knight.pgn')
  assert.match(pgn, /\[Event "Gambit Analysis"\]/)
  assert.match(pgn, /\[Site "Gambit"\]/)
  assert.match(pgn, /\[Date "2026\.12\.02"\]/)
  assert.match(pgn, /\[White "You"\]/)
  assert.match(pgn, /\[Black "Stockfish, Knight"\]/)
  assert.match(pgn, /\[Result "1-0"\]/)
  assert.match(pgn, /1\. e4 e5 2\. Qh5 Nc6 3\. Bc4 Nf6 4\. Qxf7# 1-0/)

  const parsed = new Chess()
  parsed.loadPgn(pgn)
  assert.deepEqual(parsed.history(), ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'])
})

test('buildPgnExport marks deviated lines with _analysis filename and infers * for unfinished lines', () => {
  const partial: PlaybackMove[] = [
    { from: 'e2', to: 'e4' },
    { from: 'e7', to: 'e5' },
    { from: 'g1', to: 'f3' },
  ]
  const { pgn, filename } = buildPgnExport({
    line: partial,
    whiteName: 'Alice',
    blackName: 'Bob',
    originalPgn: SERVER_PGN,
    deviated: true,
    date: '2026.12.02',
  })

  assert.equal(filename, 'Alice_vs_Bob_analysis.pgn')
  assert.match(pgn, /\[Result "\*"\]/)
  assert.match(pgn, /1\. e4 e5 2\. Nf3 \*/)

  const parsed = new Chess()
  parsed.loadPgn(pgn)
  assert.deepEqual(parsed.history(), ['e4', 'e5', 'Nf3'])
})

test('buildPgnFilename sanitizes unsafe characters', () => {
  assert.equal(buildPgnFilename('A/B:C', 'Stockfish, Knight*?', false), 'A_B_C_vs_Stockfish_Knight.pgn')
})

test('copyToClipboard returns ok on success and reports errors cleanly when denied or unavailable', async () => {
  let written = ''
  const okRes = await copyToClipboard('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1', {
    writeText: async (t: string) => {
      written = t
    },
  })
  assert.deepEqual(okRes, { ok: true })
  assert.equal(written, 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1')

  const deniedRes = await copyToClipboard('fen', {
    writeText: async () => {
      throw new Error('Permission denied')
    },
  })
  assert.equal(deniedRes.ok, false)
  assert.equal(deniedRes.error, 'Permission denied')

  const unavailableRes = await copyToClipboard('fen', undefined)
  assert.equal(unavailableRes.ok, false)
  assert.equal(unavailableRes.error, 'Clipboard unavailable')
})
