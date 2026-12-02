import assert from 'node:assert/strict'
import crypto from 'node:crypto'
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

/** Minimal RFC-6455 WebSocket server frame helpers (text frames + ping/pong/close). */
function encodeWsText(str) {
  const payload = Buffer.from(str, 'utf8')
  const len = payload.length
  let header
  if (len < 126) {
    header = Buffer.from([0x81, len])
  } else if (len < 65536) {
    header = Buffer.alloc(4)
    header[0] = 0x81
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x81
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

function attachWsDecoder(socket, onText) {
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f
      const masked = (buf[1] & 0x80) !== 0
      let len = buf[1] & 0x7f
      let offset = 2
      if (len === 126) {
        if (buf.length < 4) return
        len = buf.readUInt16BE(2)
        offset = 4
      } else if (len === 127) {
        if (buf.length < 10) return
        len = Number(buf.readBigUInt64BE(2))
        offset = 10
      }
      const maskLen = masked ? 4 : 0
      if (buf.length < offset + maskLen + len) return
      const mask = masked ? buf.subarray(offset, offset + 4) : null
      const data = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
      buf = buf.subarray(offset + maskLen + len)
      if (mask) {
        for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4]
      }
      if (opcode === 0x8) {
        socket.end()
        return
      }
      if (opcode === 0x1) {
        onText(data.toString('utf8'))
      }
    }
  })
}

// 46 legal plies (23 full moves) of a real game for long-game testing
const LONG_GAME_MOVES = [
  { from: 'e2', to: 'e4', san: 'e4' },
  { from: 'e7', to: 'e5', san: 'e5' },
  { from: 'g1', to: 'f3', san: 'Nf3' },
  { from: 'b8', to: 'c6', san: 'Nc6' },
  { from: 'f1', to: 'b5', san: 'Bb5' },
  { from: 'a7', to: 'a6', san: 'a6' },
  { from: 'b5', to: 'a4', san: 'Ba4' },
  { from: 'g8', to: 'f6', san: 'Nf6' },
  { from: 'e1', to: 'g1', san: 'O-O' },
  { from: 'f8', to: 'e7', san: 'Be7' },
  { from: 'f1', to: 'e1', san: 'Re1' },
  { from: 'b7', to: 'b5', san: 'b5' },
  { from: 'a4', to: 'b3', san: 'Bb3' },
  { from: 'd7', to: 'd6', san: 'd6' },
  { from: 'c2', to: 'c3', san: 'c3' },
  { from: 'e8', to: 'g8', san: 'O-O' },
  { from: 'h2', to: 'h3', san: 'h3' },
  { from: 'c6', to: 'a5', san: 'Na5' },
  { from: 'b3', to: 'c2', san: 'Bc2' },
  { from: 'c7', to: 'c5', san: 'c5' },
  { from: 'd2', to: 'd4', san: 'd4' },
  { from: 'd8', to: 'c7', san: 'Qc7' },
  { from: 'b1', to: 'd2', san: 'Nbd2' },
  { from: 'c5', to: 'd4', san: 'cxd4' },
  { from: 'c3', to: 'd4', san: 'cxd4' },
  { from: 'a5', to: 'c6', san: 'Nc6' },
  { from: 'd2', to: 'b3', san: 'Nb3' },
  { from: 'a6', to: 'a5', san: 'a5' },
  { from: 'c1', to: 'e3', san: 'Be3' },
  { from: 'a5', to: 'a4', san: 'a4' },
  { from: 'b3', to: 'd2', san: 'Nbd2' },
  { from: 'c8', to: 'd7', san: 'Bd7' },
  { from: 'a1', to: 'c1', san: 'Rc1' },
  { from: 'c7', to: 'b7', san: 'Qb7' },
  { from: 'd2', to: 'f1', san: 'Nf1' },
  { from: 'f8', to: 'c8', san: 'Rfc8' },
  { from: 'f1', to: 'g3', san: 'Ng3' },
  { from: 'g7', to: 'g6', san: 'g6' },
  { from: 'd1', to: 'd2', san: 'Qd2' },
  { from: 'e7', to: 'f8', san: 'Bf8' },
  { from: 'e3', to: 'h6', san: 'Bh6' },
  { from: 'f8', to: 'h6', san: 'Bxh6' },
  { from: 'd2', to: 'h6', san: 'Qxh6' },
  { from: 'c6', to: 'd4', san: 'Nxd4' },
  { from: 'f3', to: 'd4', san: 'Nxd4' },
  { from: 'e5', to: 'd4', san: 'exd4' },
]

function createMockServer() {
  const wsClients = new Set()
  let gameState = null

  const resetGame = (id = 'game-scroll-test', initialMoves = []) => {
    gameState = {
      id,
      tc: '5+0',
      white: { id: 'u1', username: 'WhitePlayer', rating: 1500 },
      black: { id: 'u2', username: 'BlackPlayer', rating: 1510 },
      moves: [...initialMoves],
      clocks: { white: 300_000, black: 300_000, ticking: initialMoves.length % 2 === 0 ? 'white' : 'black', firstMoveMs: null },
      abandonMs: { white: null, black: null },
      connected: { white: true, black: true },
      drawOfferFrom: null,
      rematchFrom: null,
      spectators: 0,
      status: 'active',
      result: null,
      you: 'white',
      chat: [],
    }
  }
  resetGame()

  const broadcast = (obj) => {
    const frame = encodeWsText(JSON.stringify(obj))
    for (const sock of wsClients) {
      if (!sock.destroyed) sock.write(frame)
    }
  }

  const server = http.createServer((req, res) => {
    const urlPath = (req.url || '/').split('?')[0]
    if (urlPath === '/api/me') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          ok: true,
          data: { id: 'u1', username: 'WhitePlayer', rating: 1500, games: 10, wins: 5, draws: 2, losses: 3, guest: false, createdAt: 0 },
        }),
      )
      return
    }
    if (urlPath === '/api/auth/ticket') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: true, data: { ticket: 'mock-ticket', expiresIn: 60 } }))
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

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.destroy()
      return
    }
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    wsClients.add(socket)
    socket.on('close', () => wsClients.delete(socket))
    socket.on('error', () => wsClients.delete(socket))

    attachWsDecoder(socket, (text) => {
      try {
        const msg = JSON.parse(text)
        if (msg.type === 'spectate' && gameState && msg.gameId === gameState.id) {
          socket.write(encodeWsText(JSON.stringify({ type: 'game_state', game: gameState })))
        } else if (msg.type === 'move' && gameState && msg.gameId === gameState.id) {
          const next = LONG_GAME_MOVES[gameState.moves.length]
          const san = next && next.from === msg.move.from && next.to === msg.move.to ? next.san : `${msg.move.from}-${msg.move.to}`
          const wire = { ...msg.move, san }
          gameState.moves.push(wire)
          gameState.clocks.ticking = gameState.moves.length % 2 === 0 ? 'white' : 'black'
          broadcast({
            type: 'move',
            gameId: gameState.id,
            move: wire,
            ply: gameState.moves.length,
            clocks: gameState.clocks,
            drawOfferFrom: null,
          })
        }
      } catch {
        // ignore
      }
    })
  })

  return {
    server,
    resetGame,
    get wsCount() {
      return wsClients.size
    },
    pushWsMove(move) {
      gameState.moves.push(move)
      gameState.clocks.ticking = gameState.moves.length % 2 === 0 ? 'white' : 'black'
      broadcast({
        type: 'move',
        gameId: gameState.id,
        move,
        ply: gameState.moves.length,
        clocks: gameState.clocks,
        drawOfferFrom: null,
      })
    },
    pushWsChat(from, text) {
      const line = { from, text, at: Date.now() }
      gameState.chat.push(line)
      broadcast({ type: 'chat', gameId: gameState.id, line })
    },
    start() {
      return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server.address().port))
      })
    },
    stop() {
      for (const s of wsClients) s.destroy()
      return new Promise((resolve) => server.close(() => resolve()))
    },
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
    proc.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`Chrome exited ${code}: ${stderr}`))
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

async function waitFor(fn, timeoutMs = 5000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const val = await fn()
    if (val) return val
    await wait(40)
  }
  throw new Error(`Timed out waiting for ${label}`)
}

async function clickSquare(cdp, sid, sq) {
  const pt = await evalJs(
    cdp,
    sid,
    `(() => {
      const board = document.querySelector('[role="grid"][aria-label="Chess board"]');
      if (!board) return null;
      const rect = board.getBoundingClientRect();
      const file = 'abcdefgh'.indexOf(${JSON.stringify(sq[0])});
      const rank = Number(${JSON.stringify(sq[1])}) - 1;
      return {
        x: rect.left + (file + 0.5) * (rect.width / 8),
        y: rect.top + (7 - rank + 0.5) * (rect.height / 8),
      };
    })()`,
  )
  assert.ok(pt, `Board not found when clicking ${sq}`)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sid)
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 }, sid)
}

async function makeMove(cdp, sid, from, to) {
  await clickSquare(cdp, sid, from)
  await wait(30)
  await clickSquare(cdp, sid, to)
  await wait(80)
}

const chromeBin = findChromeBinary()

describe('Gambit move-history scroll regression (real Chromium)', { skip: !chromeBin || !fs.existsSync(DIST) }, () => {
  let mock
  let port
  let chrome
  let cdp

  before(async () => {
    mock = createMockServer()
    port = await mock.start()
    chrome = await launchChrome(chromeBin)
    cdp = await CDP.connect(chrome.wsUrl)
  })

  after(async () => {
    cdp?.close()
    chrome?.proc.kill()
    await mock?.stop()
  })

  async function openPage({ width, height, mobile }) {
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' })
    const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true })
    await cdp.send('Page.enable', {}, sid)
    await cdp.send('Runtime.enable', {}, sid)
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width, height, deviceScaleFactor: mobile ? 2 : 1, mobile },
      sid,
    )
    return {
      sid,
      close: () => cdp.send('Target.closeTarget', { targetId }),
    }
  }

  test('Mobile (390x844 & 375x667): local moves and expanding move table never scroll window', async () => {
    for (const vp of [
      { width: 390, height: 844, mobile: true },
      { width: 375, height: 667, mobile: true },
    ]) {
      const page = await openPage(vp)
      try {
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/computer` }, page.sid)
        await wait(400)
        await evalJs(
          cdp,
          page.sid,
          `localStorage.setItem('gambit.offline', JSON.stringify({ mode: 'local', level: 3, color: 'white', moves: [], resigned: null }))`,
        )
        await cdp.send('Page.reload', {}, page.sid)
        await waitFor(
          () => evalJs(cdp, page.sid, `Boolean(document.querySelector('[role="grid"][aria-label="Chess board"]'))`),
          5000,
          'chess board',
        )
        // Wait for the 240ms .animate-page entrance transform (translateY(6px) -> none) and fonts to settle
        await wait(350)

        const initial = await evalJs(
          cdp,
          page.sid,
          `({ scrollY: window.scrollY, boardTop: Math.round(document.querySelector('[role="grid"]').getBoundingClientRect().top) })`,
        )
        assert.equal(initial.scrollY, 0)

        // Play 16 plies (8 full moves) to expand the move-history table past the fold
        for (let i = 0; i < 16; i++) {
          const mv = LONG_GAME_MOVES[i]
          await makeMove(cdp, page.sid, mv.from, mv.to)
          const st = await evalJs(
            cdp,
            page.sid,
            `({
              scrollY: Math.round(window.scrollY),
              boardTop: Math.round(document.querySelector('[role="grid"]').getBoundingClientRect().top),
              moveCount: document.querySelectorAll('[data-current]').length,
            })`,
          )
          assert.equal(st.moveCount, i + 1, `Expected ${i + 1} moves rendered on ${vp.width}x${vp.height}`)
          assert.equal(st.scrollY, 0, `Viewport scrolled to ${st.scrollY}px after ply ${i + 1} (${mv.san}) on ${vp.width}x${vp.height}`)
          assert.equal(st.boardTop, initial.boardTop, `Board shifted vertically after ply ${i + 1} on ${vp.width}x${vp.height}`)
        }
      } finally {
        await page.close()
      }
    }
  })

  test('Mobile (390x844): WebSocket opponent moves, rapid consecutive moves, long game (46 plies), and internal MoveList scroll', async () => {
    mock.resetGame('game-scroll-test', [])
    const page = await openPage({ width: 390, height: 844, mobile: true })
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, page.sid)
      await wait(300)
      await evalJs(cdp, page.sid, `localStorage.setItem('gambit.token', 'test-jwt')`)
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/play/game-scroll-test` }, page.sid)
      await waitFor(
        () => evalJs(cdp, page.sid, `Boolean(document.querySelector('[role="grid"][aria-label="Chess board"]'))`),
        5000,
        'live game board',
      )

      // 1. Local move (White: e4) + WebSocket opponent move (Black: e5)
      await makeMove(cdp, page.sid, 'e2', 'e4')
      await waitFor(() => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === 1`), 3000, 'ply 1')
      mock.pushWsMove(LONG_GAME_MOVES[1])
      await waitFor(() => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === 2`), 3000, 'ply 2')

      assert.equal(await evalJs(cdp, page.sid, `Math.round(window.scrollY)`), 0)

      // 2. Rapid consecutive WebSocket moves through ply 46 (long game)
      for (let i = 2; i < LONG_GAME_MOVES.length; i++) {
        mock.pushWsMove(LONG_GAME_MOVES[i])
        await wait(12)
      }
      await waitFor(
        () => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === ${LONG_GAME_MOVES.length}`),
        5000,
        'all 46 plies rendered',
      )
      await wait(120)

      const longState = await evalJs(
        cdp,
        page.sid,
        `(() => {
          const list = document.querySelector('.scroll-thin');
          const current = list?.querySelector('[data-current="true"]');
          const lRect = list.getBoundingClientRect();
          const cRect = current.getBoundingClientRect();
          return {
            windowScrollY: Math.round(window.scrollY),
            listScrollTop: Math.round(list.scrollTop),
            listScrollHeight: list.scrollHeight,
            listClientHeight: list.clientHeight,
            currentVisibleInList: cRect.top >= lRect.top - 1 && cRect.bottom <= lRect.bottom + 1,
          };
        })()`,
      )

      assert.equal(longState.windowScrollY, 0, 'Window must stay at scrollY=0 after 46 rapid WebSocket moves')
      assert.ok(longState.listScrollHeight > longState.listClientHeight, 'MoveList should overflow in a 46-ply game')
      assert.ok(longState.listScrollTop > 0, 'MoveList should scroll internally to keep latest move visible')
      assert.ok(longState.currentVisibleInList, 'Active move should be visible inside MoveList scrollport')

      // 3. Move navigation (First move / Last move) works without moving window.scrollY
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="First move"]').click()`)
      await wait(80)
      assert.equal(await evalJs(cdp, page.sid, `Math.round(window.scrollY)`), 0, 'First move nav must not scroll window')
      await evalJs(cdp, page.sid, `document.querySelector('button[aria-label="Last move"]').click()`)
      await wait(80)
      assert.equal(await evalJs(cdp, page.sid, `Math.round(window.scrollY)`), 0, 'Last move nav must not scroll window')
    } finally {
      await page.close()
    }
  })

  test('Mobile (390x844): manual scroll to move history is preserved while continuing to play', async () => {
    mock.resetGame('game-scroll-manual', LONG_GAME_MOVES.slice(0, 10))
    const page = await openPage({ width: 390, height: 844, mobile: true })
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, page.sid)
      await wait(300)
      await evalJs(cdp, page.sid, `localStorage.setItem('gambit.token', 'test-jwt')`)
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/play/game-scroll-manual` }, page.sid)
      await waitFor(
        () => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === 10`),
        5000,
        '10 initial plies',
      )

      // User manually scrolls down to inspect move history
      await evalJs(cdp, page.sid, `window.scrollTo(0, 260)`)
      await wait(80)
      const beforeScrollY = await evalJs(cdp, page.sid, `Math.round(window.scrollY)`)
      assert.ok(beforeScrollY >= 200, `Expected manual scroll to work, got ${beforeScrollY}`)

      // Moves continue arriving over WebSocket while user stays at manual scroll position
      for (let i = 10; i < 24; i++) {
        mock.pushWsMove(LONG_GAME_MOVES[i])
        await wait(25)
      }
      await waitFor(
        () => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === 24`),
        5000,
        '24 plies',
      )
      await wait(100)

      const afterScrollY = await evalJs(cdp, page.sid, `Math.round(window.scrollY)`)
      assert.equal(afterScrollY, beforeScrollY, `Manual scroll position jumped from ${beforeScrollY} to ${afterScrollY}`)

      // User can still scroll freely back to top
      await evalJs(cdp, page.sid, `window.scrollTo(0, 0)`)
      await wait(50)
      assert.equal(await evalJs(cdp, page.sid, `Math.round(window.scrollY)`), 0)
    } finally {
      await page.close()
    }
  })

  test('Mobile (390x844): incoming WebSocket chat messages do not scroll window', async () => {
    mock.resetGame('game-scroll-chat', LONG_GAME_MOVES.slice(0, 4))
    const page = await openPage({ width: 390, height: 844, mobile: true })
    try {
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, page.sid)
      await wait(300)
      await evalJs(cdp, page.sid, `localStorage.setItem('gambit.token', 'test-jwt')`)
      await evalJs(cdp, page.sid, `sessionStorage.setItem('gambit_chat_game-scroll-chat', '1')`)
      await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/play/game-scroll-chat` }, page.sid)
      await waitFor(
        () => evalJs(cdp, page.sid, `Boolean(document.querySelector('input[aria-label="Chat message"]'))`),
        5000,
        'chat input',
      )

      assert.equal(await evalJs(cdp, page.sid, `Math.round(window.scrollY)`), 0)

      for (let i = 0; i < 20; i++) {
        mock.pushWsChat('BlackPlayer', `Message number ${i + 1}`)
        await wait(15)
      }
      await wait(100)

      const chatState = await evalJs(
        cdp,
        page.sid,
        `(() => {
          const box = document.querySelector('.scroll-thin');
          return {
            windowScrollY: Math.round(window.scrollY),
            boxScrollTop: Math.round(box.scrollTop),
            boxScrollHeight: box.scrollHeight,
            boxClientHeight: box.clientHeight,
          };
        })()`,
      )
      assert.equal(chatState.windowScrollY, 0, 'Incoming chat messages must not scroll the page viewport')
      assert.ok(chatState.boxScrollTop > 0, 'Chat container should still auto-scroll internally to latest message')
    } finally {
      await page.close()
    }
  })

  test('Desktop (1280x800 & short 1280x620): moves do not alter viewport scroll position', async () => {
    for (const vp of [
      { width: 1280, height: 800, mobile: false },
      { width: 1280, height: 620, mobile: false },
    ]) {
      mock.resetGame(`game-desktop-${vp.height}`, [])
      const page = await openPage(vp)
      try {
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, page.sid)
        await wait(300)
        await evalJs(cdp, page.sid, `localStorage.setItem('gambit.token', 'test-jwt')`)
        await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/play/game-desktop-${vp.height}` }, page.sid)
        await waitFor(
          () => evalJs(cdp, page.sid, `Boolean(document.querySelector('[role="grid"][aria-label="Chess board"]'))`),
          5000,
          'desktop board',
        )

        // Start at scrollY=0, play 30 plies
        for (let i = 0; i < 30; i++) {
          mock.pushWsMove(LONG_GAME_MOVES[i])
          await wait(15)
        }
        await waitFor(
          () => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === 30`),
          5000,
          '30 plies on desktop',
        )
        assert.equal(
          await evalJs(cdp, page.sid, `Math.round(window.scrollY)`),
          0,
          `Desktop ${vp.width}x${vp.height} scrolled unexpectedly from top`,
        )

        // Manually scroll down slightly (if scrollable), then push 16 more plies
        await evalJs(cdp, page.sid, `window.scrollTo(0, 60)`)
        await wait(60)
        const manualY = await evalJs(cdp, page.sid, `Math.round(window.scrollY)`)

        for (let i = 30; i < LONG_GAME_MOVES.length; i++) {
          mock.pushWsMove(LONG_GAME_MOVES[i])
          await wait(15)
        }
        await waitFor(
          () => evalJs(cdp, page.sid, `document.querySelectorAll('[data-current]').length === ${LONG_GAME_MOVES.length}`),
          5000,
          '46 plies on desktop',
        )
        assert.equal(
          await evalJs(cdp, page.sid, `Math.round(window.scrollY)`),
          manualY,
          `Desktop ${vp.width}x${vp.height} changed manual scroll position`,
        )
      } finally {
        await page.close()
      }
    }
  })
})
