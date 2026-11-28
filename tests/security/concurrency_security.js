import { WebSocket } from 'ws';

const BASE_URL = process.env.BASE_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

console.log(`Starting Gambit Concurrency, Race Condition & Security Audit against: ${BASE_URL}`);

async function api(path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (res.status === 429) {
    console.log(`  [429] Rate limit hit on ${path}, cooling down 20s...`);
    await new Promise((r) => setTimeout(r, 20000));
    return api(path, options);
  }
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function createGuest() {
  const res = await api('/api/auth/guest', { method: 'POST' });
  return { token: res.data.data.token, user: res.data.data.user };
}

async function getTicket(token) {
  const res = await api('/api/auth/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  return res.data.data.ticket;
}

class TestClient {
  constructor(name) {
    this.name = name;
    this.token = null;
    this.user = null;
    this.ws = null;
    this.messages = [];
  }

  async setup() {
    const guest = await createGuest();
    this.token = guest.token;
    this.user = guest.user;
    const ticket = await getTicket(this.token);
    return this.connectWithTicket(ticket);
  }

  async connectWithTicket(ticket) {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(`${WS_URL}?ticket=${ticket}`);
      this.ws.on('message', (raw) => {
        try {
          this.messages.push(JSON.parse(raw.toString()));
        } catch {
          /* pass */
        }
      });
      this.ws.on('open', resolve);
      this.ws.on('error', reject);
    });
  }

  send(msg) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close() {
    if (this.ws) this.ws.close();
  }
}

async function runSecurityTests() {
  const results = [];

  // TEST 1: Reject WebSocket connection without ticket or token
  console.log('\n--- Test 1: Unauthorized WS connection without ticket ---');
  await new Promise((resolve) => {
    const ws = new WebSocket(WS_URL);
    ws.on('unexpected-response', (req, res) => {
      const pass = res.statusCode === 401;
      console.log(`  Expected HTTP 401: Received ${res.statusCode} (${pass ? 'PASS' : 'FAIL'})`);
      results.push({ test: 'WS connection without ticket rejected', pass });
      resolve();
    });
    ws.on('open', () => {
      console.error('  FAIL: Anonymous socket was opened!');
      results.push({ test: 'WS connection without ticket rejected', pass: false });
      ws.close();
      resolve();
    });
    ws.on('error', resolve);
  });

  // TEST 2: Single-use ticket reuse prevention
  console.log('\n--- Test 2: Ticket reuse prevention (single-use atomic consumption) ---');
  const u1 = await createGuest();
  const t1 = await getTicket(u1.token);
  // First connection succeeds
  const ws1 = new WebSocket(`${WS_URL}?ticket=${t1}`);
  await new Promise((resolve) => ws1.on('open', resolve));
  console.log('  First connection with ticket opened successfully.');

  // Second connection with same ticket MUST fail with 401
  await new Promise((resolve) => {
    const ws2 = new WebSocket(`${WS_URL}?ticket=${t1}`);
    ws2.on('unexpected-response', (req, res) => {
      const pass = res.statusCode === 401;
      console.log(`  Second connection with replayed ticket returned HTTP ${res.statusCode} (${pass ? 'PASS' : 'FAIL'})`);
      results.push({ test: 'Single-use ticket replay rejected', pass });
      resolve();
    });
    ws2.on('open', () => {
      console.error('  FAIL: Reused ticket was accepted!');
      results.push({ test: 'Single-use ticket replay rejected', pass: false });
      ws2.close();
      resolve();
    });
    ws2.on('error', resolve);
  });
  ws1.close();

  // TEST 3: Oversized payload rejection (>8KB WebSocket limit)
  console.log('\n--- Test 3: Oversized WebSocket payload rejection (>8KB) ---');
  const c3 = new TestClient('C3');
  await c3.setup();
  const oversizedPayload = { type: 'chat', text: 'A'.repeat(16 * 1024) }; // 16KB
  c3.send(oversizedPayload);
  await new Promise((r) => setTimeout(r, 600));
  const socketClosed = c3.ws.readyState === WebSocket.CLOSING || c3.ws.readyState === WebSocket.CLOSED;
  console.log(`  Oversized payload socket closure state: ${c3.ws.readyState} (${socketClosed ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Oversized payload drops socket', pass: socketClosed });
  c3.close();

  // TEST 4: Non-player move impersonation rejection
  console.log("\n--- Test 4: Impersonation / Unauthorized move submission ---");
  const pA = new TestClient('PlayerA');
  const pB = new TestClient('PlayerB');
  const attacker = new TestClient('Attacker');
  await Promise.all([pA.setup(), pB.setup(), attacker.setup()]);

  pA.send({ type: 'create_room', tc: '5+3', color: 'white' });
  await new Promise((r) => setTimeout(r, 400));
  const lobby = pA.messages.find((m) => m.type === 'lobby' && m.room);
  const code = lobby.room.code;

  pB.send({ type: 'join_room', code });
  await new Promise((r) => setTimeout(r, 600));
  const state = pA.messages.find((m) => m.type === 'game_state');
  const gameId = state.game.id;

  // Attacker attempts to submit a move on gameId
  attacker.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
  await new Promise((r) => setTimeout(r, 600));
  const attackerErr = attacker.messages.find((m) => m.type === 'move_rejected' || m.type === 'error');
  // Attacker is ignored or rejected
  const attackerMoves = pA.messages.filter((m) => m.type === 'move');
  const passImpersonation = attackerMoves.length === 0;
  console.log(`  Attacker move on active game applied: ${attackerMoves.length} (${passImpersonation ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Unauthorized non-participant move rejected', pass: passImpersonation });

  // TEST 5: Duplicate move submission race condition
  console.log("\n--- Test 5: Simultaneous duplicate move submission ---");
  const whiteClient = state.game.you === 'white' ? pA : pB;
  // White sends the exact same move twice simultaneously in rapid burst
  whiteClient.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
  whiteClient.send({ type: 'move', gameId, move: { from: 'e2', to: 'e4' } });
  await new Promise((r) => setTimeout(r, 800));

  const whiteMoves = pA.messages.filter((m) => m.type === 'move');
  const whiteRejections = whiteClient.messages.filter((m) => m.type === 'move_rejected');
  const passDuplicate = whiteMoves.length === 1 && whiteRejections.length >= 1;
  console.log(`  Duplicate move: processed=${whiteMoves.length}, rejected=${whiteRejections.length} (${passDuplicate ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Duplicate move race condition safely rejected', pass: passDuplicate });

  // TEST 6: Simultaneous resignation race condition
  console.log("\n--- Test 6: Simultaneous dual resignation race condition ---");
  pA.send({ type: 'resign', gameId });
  pB.send({ type: 'resign', gameId });
  await new Promise((r) => setTimeout(r, 800));

  const gameOvers = pA.messages.filter((m) => m.type === 'game_over');
  const passResign = gameOvers.length === 1 && gameOvers[0].result !== null;
  console.log(`  Dual resignation game_over events: ${gameOvers.length}, Winner: ${gameOvers[0]?.result?.winner} (${passResign ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Simultaneous resignation produces exactly one winner', pass: passResign });

  pA.close();
  pB.close();
  attacker.close();

  // TEST 7: Expired JWT rejection
  console.log("\n--- Test 7: Expired / invalid JWT authorization rejection ---");
  const badJwtRes = await api('/api/auth/ticket', {
    method: 'POST',
    headers: { Authorization: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.invalid.signature' },
  });
  const passExpiredJwt = badJwtRes.status === 401;
  console.log(`  Tampered JWT returned HTTP ${badJwtRes.status} (${passExpiredJwt ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Tampered JWT rejected with HTTP 401', pass: passExpiredJwt });

  // TEST 8: Session revocation & logout enforcement
  console.log("\n--- Test 8: Logout and session revocation enforcement ---");
  const u8 = await createGuest();
  const logoutRes = await api('/api/auth/logout', {
    method: 'POST',
    headers: { Authorization: `Bearer ${u8.token}` },
  });
  console.log(`  Logout response status: ${logoutRes.status}`);

  // After logout, token must fail to issue ticket
  const postLogoutTicket = await api('/api/auth/ticket', {
    method: 'POST',
    headers: { Authorization: `Bearer ${u8.token}` },
  });
  const passRevoked = postLogoutTicket.status === 401;
  console.log(`  Post-logout ticket request returned HTTP ${postLogoutTicket.status} (${passRevoked ? 'PASS' : 'FAIL'})`);
  results.push({ test: 'Revoked session rejects subsequent requests', pass: passRevoked });

  // Summary
  console.log('\n======================================================');
  console.log('SECURITY & CONCURRENCY TEST MATRIX SUMMARY:');
  console.log('======================================================');
  for (const r of results) {
    console.log(`${r.pass ? '✔ PASS' : '❌ FAIL'}: ${r.test}`);
  }
}

runSecurityTests().catch(console.error);
