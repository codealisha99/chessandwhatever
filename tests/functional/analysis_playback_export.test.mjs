import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '../..')
const DIST = path.join(ROOT, 'frontend', 'dist')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
}

function findChromeBinary() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH
  }
  const cacheDirs = [
    path.join(process.env.HOME || '', 'Library/Caches/ms-playwright'),
    path.join(process.env.HOME || '', '.cache/ms-playwright'),
  ]
  for (const dir of cacheDirs) {
    if (!fs.existsSync(dir)) continue
    for (const entry of fs.readdirSync(dir)) {
      if (entry.startsWith('chromium_headless_shell-')) {
        for (const sub of ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell-mac-x64', 'chrome-linux']) {
          const bin = path.join(dir, entry, sub, 'chrome-headless-shell')
          if (fs.existsSync(bin)) return bin
        }
      }
      if (entry.startsWith('chromium-')) {
        const macBin = path.join(dir, entry, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')
        if (fs.existsSync(macBin)) return macBin
        const linuxBin = path.join(dir, entry, 'chrome-linux/chrome')
        if (fs.existsSync(linuxBin)) return linuxBin
      }
    }
  }
  const macChrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (fs.existsSync(macChrome)) return macChrome
  return null
}

const ARCHIVED_GAME = {
  id: 'game-scholars-1',
  whiteId: 'u1',
  blackId: 'u2',
  whiteName: 'Alice',
  blackName: 'Bob',
  whiteRating: 1500,
  blackRating: 1480,
  whiteDelta: 8,
  blackDelta: -8,
  tc: '5+0',
  result: '1-0',
  reason: 'checkmate',
  pgn: [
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
  ].join('\n'),
  moves: [
    { san: 'e4', uci: 'e2e4', clock: 299000 },
    { san: 'e5', uci: 'e7e5', clock: 298000 },
    { san: 'Qh5', uci: 'd1h5', clock: 297000 },
    { san: 'Nc6', uci: 'b8c6', clock: 296000 },
    { san: 'Bc4', uci: 'f1c4', clock: 295000 },
    { san: 'Nf6', uci: 'g8f6', clock: 294000 },
    { san: 'Qxf7#', uci: 'h5f7', clock: 293000 },
  ],
  startedAt: 1700000000000,
  endedAt: 1700000060000,
}

const EXPECTED_FENS = {
  start: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  ply0_e4: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  ply2_Qh5: 'rnbqkbnr/pppp1ppp/8/4p2Q/4P3/8/PPPP1PPP/RNB1KBNR b KQkq - 1 2',
  ply6_Qxf7: 'r1bqkb1r/pppp1Qpp/2n2n2/4p3/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 0 4',
}

function createServer() {
  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0]
    if (urlPath === '/api/games/game-scholars-1') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: ARCHIVED_GAME }))
      return
    }
    let filePath = path.join(DIST, urlPath === '/' ? 'index.html' : urlPath)
    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      filePath = path.join(DIST, 'index.html')
    }
    const ext = path.extname(filePath)
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
    fs.createReadStream(filePath).pipe(res)
  })
  return {
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

class CDP {
  constructor(ws) {
    this.ws = ws
    this.id = 1
    this.pending = new Map()
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(JSON.stringify(msg.error)))
        else resolve(msg.result)
      }
    })
  }
  static async connect(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true })
      ws.addEventListener('error', rej, { once: true })
    })
    return new CDP(ws)
  }
  send(method, params = {}, sessionId) {
    const id = this.id++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  }
  close() {
    this.ws.close()
  }
}

async function launchChrome(binary) {
  const proc = spawn(
    binary,
    ['--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check', '--disable-gpu', '--no-sandbox', 'about:blank'],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = ''
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for DevTools URL: ${stderr}`)), 15_000)
    proc.stderr.on('data', (chunk) => {
      stderr += chunk.toString()
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        clearTimeout(timer)
        resolve(m[1])
      }
    })
  })
  return { proc, wsUrl }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))
async function evalJs(cdp, sid, expression) {
  const res = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sid)
  if (res.exceptionDetails) throw new Error(JSON.stringify(res.exceptionDetails))
  return res.result?.value
}
async function waitFor(fn, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await wait(50)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

const chromeBin = findChromeBinary()

describe('Analysis board playback synchronization & export audit (real Chromium)', { skip: !chromeBin || !fs.existsSync(DIST) }, () => {
  let srv
  let port
  let chrome
  let cdp

  before(async () => {
    srv = createServer()
    port = await srv.start()
    chrome = await launchChrome(chromeBin)
    cdp = await CDP.connect(chrome.wsUrl)
  })

  after(async () => {
    cdp?.close()
    chrome?.proc.kill()
    await srv?.stop()
  })

  async function openAnalysisPage() {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sid)
    await cdp.send('Runtime.enable', {}, sid)
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, sid)

    // Instrument clipboard and Blob/download anchor to verify exact exported content and error paths
    await cdp.send(
      'Page.addScriptToEvaluateOnNewDocument',
      {
        source: `
          window.__clipboardWrites = [];
          window.__failClipboard = false;
          window.__downloads = [];
          window.__failDownload = false;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
              writeText: async (text) => {
                if (window.__failClipboard) throw new DOMException('NotAllowedError', 'NotAllowedError');
                window.__clipboardWrites.push(text);
              },
            },
          });
          const origCreateObjUrl = URL.createObjectURL.bind(URL);
          const blobs = new Map();
          URL.createObjectURL = (blob) => {
            if (window.__failDownload) throw new Error('Simulated blob error');
            const u = origCreateObjUrl(blob);
            blobs.set(u, blob);
            return u;
          };
          const origClick = HTMLAnchorElement.prototype.click;
          HTMLAnchorElement.prototype.click = function () {
            if (this.download && blobs.has(this.href)) {
              const b = blobs.get(this.href);
              const entry = { filename: this.download, type: b.type, text: null };
              window.__downloads.push(entry);
              b.text().then((t) => { entry.text = t; });
              return;
            }
            return origClick.apply(this, arguments);
          };
        `,
      },
      sid,
    )

    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/game/game-scholars-1` }, sid)
    await waitFor(
      () => evalJs(cdp, sid, `document.querySelectorAll('.move-cell').length === 7`),
      6000,
      'archived game moves',
    )
    return { sid, close: () => cdp.send('Target.closeTarget', { targetId }) }
  }

  async function readBoardState(sid) {
    return evalJs(
      cdp,
      sid,
      `(() => {
        const curBtn = document.querySelector('.move-cell[data-current="true"]');
        const inactiveBtn = document.querySelector('.move-cell[data-current="false"]');
        const indicator = document.querySelector('[data-testid="active-move-indicator"]')?.textContent?.trim() || null;
        const wQueen = [...document.querySelectorAll('.board-piece')].find((el) => el.style.backgroundImage.includes('white-queen'))?.style.transform || null;
        const pieceCount = document.querySelectorAll('.board-piece').length;
        const playBtn = document.querySelector('button[aria-pressed]');
        const evalTrackBg = getComputedStyle(document.querySelector('[data-testid="eval-bar"]')).backgroundColor;
        const evalFillBg = getComputedStyle(document.querySelector('[data-testid="eval-bar-fill"]')).backgroundColor;
        return {
          activeMove: curBtn?.textContent?.trim() || null,
          activeAriaCurrent: curBtn?.getAttribute('aria-current') || null,
          activeBg: curBtn ? getComputedStyle(curBtn).backgroundColor : null,
          inactiveBg: inactiveBtn ? getComputedStyle(inactiveBtn).backgroundColor : null,
          indicator,
          wQueen,
          pieceCount,
          playing: playBtn?.getAttribute('aria-pressed') === 'true',
          evalTrackBg,
          evalFillBg,
        };
      })()`,
    )
  }

  test('Playback, pause/resume, prev/next, restart, manual selection, and visual indicators stay synchronized', async () => {
    const page = await openAnalysisPage()
    try {
      const initial = await readBoardState(page.sid)
      assert.equal(initial.activeMove, 'Qxf7#')
      assert.equal(initial.activeAriaCurrent, 'step')
      assert.equal(initial.wQueen, 'translate(500%, 100%)', 'Queen should be on f7 at final move')
      assert.equal(initial.pieceCount, 31)
      assert.equal(initial.indicator, '4. Qxf7# (7/7)')
      assert.notEqual(initial.activeBg, initial.inactiveBg, 'Active move must be visually distinct from inactive moves')
      assert.notEqual(initial.evalTrackBg, initial.evalFillBg, 'EvalBar fill and track must have distinct contrast')

      // 1. Click Play from final move -> restarts at initial position (-1) and advances synchronously
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Play game"]').click()`)
      await wait(60)
      const atStart = await readBoardState(page.sid)
      assert.equal(atStart.playing, true)
      assert.equal(atStart.activeMove, null)
      assert.equal(atStart.wQueen, 'translate(300%, 700%)', 'Queen should be back on d1 at start position')
      assert.equal(atStart.pieceCount, 32)
      assert.equal(atStart.indicator, 'Start (0/7)')

      // Wait until playback reaches 2. Qh5 (ply 2) -> verify board, highlight, and indicator sync!
      await waitFor(
        async () => (await readBoardState(page.sid)).activeMove === 'Qh5',
        5000,
        'playback to reach Qh5',
      )
      const atQh5 = await readBoardState(page.sid)
      assert.equal(atQh5.wQueen, 'translate(700%, 300%)', 'Board must show Queen on h5 during playback')
      assert.equal(atQh5.indicator, '2. Qh5 (3/7)')

      // 2. Pause preserves position
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Pause playback"]').click()`)
      await wait(1200)
      const paused = await readBoardState(page.sid)
      assert.equal(paused.playing, false)
      assert.equal(paused.activeMove, 'Qh5')
      assert.equal(paused.wQueen, 'translate(700%, 300%)')

      // 3. Previous and Next synchronize both board and move list
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Previous move"]').click()`)
      await wait(60)
      const afterPrev = await readBoardState(page.sid)
      assert.equal(afterPrev.activeMove, 'e5')
      assert.equal(afterPrev.wQueen, 'translate(300%, 700%)', 'Queen returns to d1 on Previous move')
      assert.equal(afterPrev.indicator, '1… e5 (2/7)')

      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Next move"]').click()`)
      await wait(60)
      const afterNext = await readBoardState(page.sid)
      assert.equal(afterNext.activeMove, 'Qh5')
      assert.equal(afterNext.wQueen, 'translate(700%, 300%)', 'Queen moves back to h5 on Next move')

      // 4. Resume continues from current move and finishes at final position (Qxf7#)
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Play game"]').click()`)
      await waitFor(
        async () => {
          const st = await readBoardState(page.sid)
          return !st.playing && st.activeMove === 'Qxf7#'
        },
        7000,
        'playback completion at final position',
      )
      const finished = await readBoardState(page.sid)
      assert.equal(finished.wQueen, 'translate(500%, 100%)')
      assert.equal(finished.pieceCount, 31)
      assert.equal(finished.indicator, '4. Qxf7# (7/7)')

      // 5. Restart (First move) returns both views to initial position
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="First move"]').click()`)
      await wait(60)
      const restarted = await readBoardState(page.sid)
      assert.equal(restarted.activeMove, null)
      assert.equal(restarted.wQueen, 'translate(300%, 700%)')
      assert.equal(restarted.pieceCount, 32)
      assert.equal(restarted.indicator, 'Start (0/7)')

      // 6. Manual move click updates board and indicator
      await evalJs(cdp, page.sid, `[...document.querySelectorAll('.move-cell')][2].click()`)
      await wait(60)
      const jumped = await readBoardState(page.sid)
      assert.equal(jumped.activeMove, 'Qh5')
      assert.equal(jumped.wQueen, 'translate(700%, 300%)')
    } finally {
      await page.close()
    }
  })

  test('Copy FEN exports exact selected position, Download PGN exports complete game, and failures notify user', async () => {
    const page = await openAnalysisPage()
    try {
      // Final position FEN
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Copy FEN"]').click()`)
      await wait(80)
      // Start position FEN
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="First move"]').click()`)
      await wait(60)
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Copy FEN"]').click()`)
      await wait(80)
      // Ply 0 (e4) FEN
      await evalJs(cdp, page.sid, `[...document.querySelectorAll('.move-cell')][0].click()`)
      await wait(60)
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Copy FEN"]').click()`)
      await wait(80)
      // Ply 2 (Qh5) FEN
      await evalJs(cdp, page.sid, `[...document.querySelectorAll('.move-cell')][2].click()`)
      await wait(60)
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Copy FEN"]').click()`)
      await wait(80)

      const writes = await evalJs(cdp, page.sid, `window.__clipboardWrites`)
      assert.deepEqual(writes, [
        EXPECTED_FENS.ply6_Qxf7,
        EXPECTED_FENS.start,
        EXPECTED_FENS.ply0_e4,
        EXPECTED_FENS.ply2_Qh5,
      ])

      // Download PGN exports the complete game without mutating current cursor (ply 2 Qh5)
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Download PGN"]').click()`)
      await wait(120)
      const downloads = await evalJs(cdp, page.sid, `window.__downloads`)
      assert.equal(downloads.length, 1)
      assert.equal(downloads[0].filename, 'Alice_vs_Bob.pgn')
      assert.equal(downloads[0].text, ARCHIVED_GAME.pgn)

      // Confirm cursor / board state was NOT mutated by export
      const afterExport = await readBoardState(page.sid)
      assert.equal(afterExport.activeMove, 'Qh5')
      assert.equal(afterExport.wQueen, 'translate(700%, 300%)')

      // Clipboard denial triggers error toast feedback
      await evalJs(cdp, page.sid, `window.__failClipboard = true; document.querySelector('button[aria-label="Copy FEN"]').click()`)
      await waitFor(
        () => evalJs(cdp, page.sid, `document.body.textContent.includes('Could not copy FEN')`),
        3000,
        'clipboard error toast',
      )

      // Download failure triggers error toast feedback
      await evalJs(cdp, page.sid, `window.__failDownload = true; document.querySelector('button[aria-label="Download PGN"]').click()`)
      await waitFor(
        () => evalJs(cdp, page.sid, `document.body.textContent.includes('Could not download PGN')`),
        3000,
        'download error toast',
      )
    } finally {
      await page.close()
    }
  })
})
