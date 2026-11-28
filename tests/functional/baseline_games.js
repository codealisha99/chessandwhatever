import { WebSocket } from 'ws';

const BASE_URL = process.env.BASE_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

console.log(`Starting Gambit 20-Game Functional Baseline against: ${BASE_URL}`);

async function api(path, options = {}, retries = 4) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const res = await fetch(`${BASE_URL}${path}`, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
    });
    if (res.status === 429) {
      console.log(`  [RateLimited 429] on ${path}, cooling down 20s before retry (attempt ${attempt + 1}/${retries})...`);
      await new Promise((r) => setTimeout(r, 20000));
      continue;
    }
    const data = await res.json();
    if (!res.ok || data.ok === false) {
      throw new Error(`API ${path} failed (${res.status}): ${JSON.stringify(data)}`);
    }
    return data.data || data;
  }
  throw new Error(`API ${path} exhausted ${retries} retries on 429`);
}

async function createGuest() {
  const data = await api('/api/auth/guest', { method: 'POST' });
  return { token: data.token, user: data.user };
}

async function getTicket(token) {
  const data = await api('/api/auth/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  return data.ticket;
}

class PlayerClient {
  constructor(name) {
    this.name = name;
    this.token = null;
    this.user = null;
    this.ws = null;
    this.messages = [];
    this.listeners = [];
    this.pendingSends = [];
  }

  async setup() {
    const guest = await createGuest();
    this.token = guest.token;
    this.user = guest.user;
    const ticket = await getTicket(this.token);
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${WS_URL}?ticket=${ticket}`);
      this.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString());
        this.messages.push(msg);
        for (const l of [...this.listeners]) l(msg);
      });
      this.ws.on('error', reject);
      this.ws.on('open', () => {
        while (this.pendingSends.length > 0) {
          this.ws.send(this.pendingSends.shift());
        }
        this.waitFor('hello', 10000).then(() => resolve(this)).catch(reject);
      });
    });
  }

  send(msg) {
    const raw = JSON.stringify(msg);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(raw);
    } else {
      this.pendingSends.push(raw);
    }
  }

  waitFor(type, timeoutMs = 8000, predicate = () => true) {
    return new Promise((resolve, reject) => {
      const match = this.messages.find((m) => m.type === type && predicate(m));
      if (match) return resolve(match);

      const timer = setTimeout(() => {
        this.listeners = this.listeners.filter((l) => l !== handler);
        reject(new Error(`[${this.name}] Timeout waiting for message type: ${type} (received ${this.messages.map(m=>m.type).join(', ')})`));
      }, timeoutMs);

      const handler = (m) => {
        if (m.type === type && predicate(m)) {
          clearTimeout(timer);
          this.listeners = this.listeners.filter((l) => l !== handler);
          resolve(m);
        }
      };
      this.listeners.push(handler);
    });
  }

  close() {
    if (this.ws) {
      this.ws.close();
    }
  }
}

async function runGame(gameNum, scenario) {
  const start = Date.now();
  console.log(`\n--- Game ${gameNum}/20: [${scenario.name}] ---`);

  const p1 = new PlayerClient(`P1-G${gameNum}`);
  const p2 = new PlayerClient(`P2-G${gameNum}`);
  await Promise.all([p1.setup(), p2.setup()]);

  let gameId = null;
  let p1Color = null;
  let p2Color = null;

  if (scenario.mode === 'room') {
    p1.send({ type: 'create_room', tc: '5+3', color: 'white' });
    const lobby = await p1.waitFor('lobby', 8000, (m) => m.room && m.room.code);
    const code = lobby.room.code;
    await new Promise((r) => setTimeout(r, 100));
    p2.send({ type: 'join_room', code });
  } else if (scenario.mode === 'queue') {
    p1.send({ type: 'queue', tc: '3+2' });
    await new Promise((r) => setTimeout(r, 100));
    p2.send({ type: 'queue', tc: '3+2' });
  }

  const [s1, s2] = await Promise.all([
    p1.waitFor('game_state', 10000, (m) => m.game.status === 'active'),
    p2.waitFor('game_state', 10000, (m) => m.game.status === 'active'),
  ]);

  gameId = s1.game.id;
  p1Color = s1.game.you;
  p2Color = s2.game.you;

  if (!p1Color || !p2Color || p1Color === p2Color) {
    throw new Error(`Color assignment error: P1=${p1Color}, P2=${p2Color}`);
  }

  const whitePlayer = p1Color === 'white' ? p1 : p2;
  const blackPlayer = p1Color === 'black' ? p1 : p2;

  // Execute scenario specific actions
  await scenario.execute({ whitePlayer, blackPlayer, p1, p2, gameId });

  // Wait for game completion
  const [fin1, fin2] = await Promise.all([
    p1.waitFor('game_over', 10000),
    p2.waitFor('game_over', 10000),
  ]);

  const elapsed = Date.now() - start;
  console.log(`✔ Game ${gameNum} finished (${elapsed}ms). Result: ${fin1.result?.winner || 'Draw'} (${fin1.result?.reason})`);

  // Persistence check
  if (scenario.checkDb !== false) {
    await new Promise((r) => setTimeout(r, 700)); // wait for async db write
    const saved = await api(`/api/games/${gameId}`);
    if (!saved || saved.id !== gameId) {
      throw new Error(`Game ${gameId} not found in database!`);
    }
    console.log(`  └─ DB persistence verified: PGN length = ${saved.pgn?.length || 0}, Result = ${saved.result}`);
  }

  p1.close();
  p2.close();
  return { gameNum, name: scenario.name, elapsed, result: fin1.result };
}

// 20 test scenarios
const scenarios = [
  // 1-5: Scholar's Mate / 4-move checkmate
  ...Array.from({ length: 5 }, (_, i) => ({
    name: `Scholar's Mate #${i + 1}`,
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      // 1. e4 e5
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      // 2. Bc4 Nc6
      whitePlayer.send({ type: 'move', gameId, move: { from: 'f1', to: 'c4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'b8', to: 'c6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 4);

      // 3. Qh5 Nf6??
      whitePlayer.send({ type: 'move', gameId, move: { from: 'd1', to: 'h5' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 5);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'g8', to: 'f6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 6);

      // 4. Qxf7#
      whitePlayer.send({ type: 'move', gameId, move: { from: 'h5', to: 'f7' } });
    },
  })),

  // 6-8: Fool's Mate (Fastest Mate)
  ...Array.from({ length: 3 }, (_, i) => ({
    name: `Fool's Mate #${i + 1}`,
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      // 1. f3 e5
      whitePlayer.send({ type: 'move', gameId, move: { from: 'f2', to: 'f3' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      // 2. g4 Qh4#
      whitePlayer.send({ type: 'move', gameId, move: { from: 'g2', to: 'g4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'd8', to: 'h4' } });
    },
  })),

  // 9-11: Resignation scenarios (after 2 moves so rating applies)
  {
    name: 'White Resignation',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'd7', to: 'd5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);
      whitePlayer.send({ type: 'resign', gameId });
    },
  },
  {
    name: 'Black Resignation',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'd2', to: 'd4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'g8', to: 'f6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);
      blackPlayer.send({ type: 'resign', gameId });
    },
  },
  {
    name: 'Resignation after longer play',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'c7', to: 'c5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);
      whitePlayer.send({ type: 'move', gameId, move: { from: 'g1', to: 'f3' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'd7', to: 'd6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 4);
      blackPlayer.send({ type: 'resign', gameId });
    },
  },

  // 12-13: Draw Agreement
  {
    name: 'Draw Offer and Acceptance',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      whitePlayer.send({ type: 'draw_offer', gameId });
      await blackPlayer.waitFor('draw_offer', 8000, (m) => m.from === 'white');

      blackPlayer.send({ type: 'draw_respond', gameId, accept: true });
    },
  },
  {
    name: 'Draw Offer Declined then Resignation',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      blackPlayer.send({ type: 'draw_offer', gameId });
      await whitePlayer.waitFor('draw_offer', 8000, (m) => m.from === 'black');

      whitePlayer.send({ type: 'draw_respond', gameId, accept: false });
      await blackPlayer.waitFor('draw_offer', 8000, (m) => m.from === null);

      whitePlayer.send({ type: 'move', gameId, move: { from: 'g1', to: 'f3' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);

      blackPlayer.send({ type: 'resign', gameId });
    },
  },

  // 14: Invalid move rejection & turn enforcement before completion
  {
    name: 'Illegal & Out-of-turn Rejection',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      // 1. Black tries to move first (out of turn)
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      const err1 = await blackPlayer.waitFor('move_rejected', 8000);
      console.log(`    Verified rejection: out-of-turn move rejected with "${err1.reason}"`);

      // 2. White tries illegal pawn leap e2 -> e5
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e5' } });
      const err2 = await whitePlayer.waitFor('move_rejected', 8000);
      console.log(`    Verified rejection: illegal move rejected with "${err2.reason}"`);

      // 3. Now play legal fool's mate to finish
      whitePlayer.send({ type: 'move', gameId, move: { from: 'f2', to: 'f3' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);
      whitePlayer.send({ type: 'move', gameId, move: { from: 'g2', to: 'g4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'd8', to: 'h4' } });
    },
  },

  // 15-18: Matchmaking Queue Mode Games (Simulate 1v1 queue matching)
  ...Array.from({ length: 4 }, (_, i) => ({
    name: `Matchmaking Queue Match #${i + 1}`,
    mode: 'queue',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'c7', to: 'c5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);
      whitePlayer.send({ type: 'move', gameId, move: { from: 'g1', to: 'f3' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'd7', to: 'd6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 4);
      whitePlayer.send({ type: 'resign', gameId });
    },
  })),

  // 19: In-game chat test followed by mate
  {
    name: 'In-Game Chat and Scholar Mate',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'chat', gameId, text: 'Hello from White!' });
      const chatMsg = await blackPlayer.waitFor('chat', 8000);
      console.log(`    Verified chat delivery: "${chatMsg.line.text}" received by opponent`);

      // 1. e4 e5
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      // 2. Bc4 Nc6
      whitePlayer.send({ type: 'move', gameId, move: { from: 'f1', to: 'c4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 3);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'b8', to: 'c6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 4);

      // 3. Qh5 Nf6??
      whitePlayer.send({ type: 'move', gameId, move: { from: 'd1', to: 'h5' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 5);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'g8', to: 'f6' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 6);

      // 4. Qxf7#
      whitePlayer.send({ type: 'move', gameId, move: { from: 'h5', to: 'f7' } });
    },
  },

  // 20: Disconnection & Reconnection during game
  {
    name: 'Mid-Game Disconnect & Reconnect Recovery',
    mode: 'room',
    execute: async ({ whitePlayer, blackPlayer, gameId }) => {
      whitePlayer.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
      await blackPlayer.waitFor('move', 8000, (m) => m.ply === 1);
      blackPlayer.send({ type: 'move', gameId, move: { from: 'e7', to: 'e5' } });
      await whitePlayer.waitFor('move', 8000, (m) => m.ply === 2);

      // Simulate Black disconnecting
      console.log('    Simulating Black player disconnection...');
      blackPlayer.ws.close();

      // White sees Black presence change
      await whitePlayer.waitFor('presence', 8000, (m) => m.color === 'black' && m.connected === false);
      console.log('    White observed Black disconnected status in real-time');

      // Black reconnects with fresh ticket
      const newTicket = await getTicket(blackPlayer.token);
      blackPlayer.ws = new WebSocket(`${WS_URL}?ticket=${newTicket}`);
      await new Promise((resolve) => {
        blackPlayer.ws.on('open', resolve);
        blackPlayer.ws.on('message', (raw) => {
          const m = JSON.parse(raw.toString());
          blackPlayer.messages.push(m);
          for (const l of [...blackPlayer.listeners]) l(m);
        });
      });

      // Black receives restored game state upon reconnection
      const reconnectedState = await blackPlayer.waitFor('game_state', 8000, (m) => m.game.id === gameId);
      console.log(`    Black reconnected successfully, active game resumed with ${reconnectedState.game.moves.length} moves on board`);

      // White observes Black reconnected
      await whitePlayer.waitFor('presence', 8000, (m) => m.color === 'black' && m.connected === true);
      console.log('    White observed Black reconnected status');

      // Finish game: Black resigns
      blackPlayer.send({ type: 'resign', gameId });
    },
  },
];

async function main() {
  const results = [];
  const startAll = Date.now();
  for (let i = 0; i < scenarios.length; i++) {
    try {
      const res = await runGame(i + 1, scenarios[i]);
      results.push(res);
    } catch (err) {
      console.error(`❌ Game ${i + 1} FAILED:`, err);
      process.exit(1);
    }
  }

  const totalTime = Date.now() - startAll;
  console.log(`\n======================================================`);
  console.log(`🎉 ALL 20 FUNCTIONAL BASELINE GAMES PASSED! (${(totalTime / 1000).toFixed(2)}s)`);
  console.log(`======================================================`);
}

main().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
