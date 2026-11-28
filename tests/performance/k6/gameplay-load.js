import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

const moveSubmissionLatency = new Trend('move_submission_latency_ms', true);
const moveSuccessRate = new Rate('move_success_rate');
const completedGames = new Counter('completed_games_total');

const tokensData = JSON.parse(open('./tokens.json'));

export const options = {
  scenarios: {
    gameplay: {
      executor: 'per-vu-iterations',
      vus: 20, // 10 simultaneous 1v1 games
      iterations: 1,
      maxDuration: '3m',
    },
  },
  thresholds: {
    move_submission_latency_ms: ['p(95)<300', 'p(99)<750'],
    move_success_rate: ['rate>0.98'],
  },
};

// Deterministic moves for Scholar's mate:
// 1. e2-e4 e7-e5
// 2. f1-c4 b8-c6
// 3. d1-h5 g8-f6
// 4. h5-f7#
const movesSeq = [
  { side: 'white', from: 'e2', to: 'e4' },
  { side: 'black', from: 'e7', to: 'e5' },
  { side: 'white', from: 'f1', to: 'c4' },
  { side: 'black', from: 'b8', to: 'c6' },
  { side: 'white', from: 'd1', to: 'h5' },
  { side: 'black', from: 'g8', to: 'f6' },
  { side: 'white', from: 'h5', to: 'f7' },
];

export default function () {
  const account = tokensData[__VU % tokensData.length];
  const token = account.token;

  // Obtain ticket
  const ticketRes = http.post(`${BASE_URL}/api/auth/ticket`, null, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: '10s',
  });
  if (ticketRes.status !== 200) {
    moveSuccessRate.add(0);
    return;
  }
  const ticket = JSON.parse(ticketRes.body).data.ticket;

  let gameId = null;
  let playerColor = null;
  let currentPly = 0;
  let lastMoveSendTime = 0;

  ws.connect(`${WS_URL}?ticket=${ticket}`, {}, function (socket) {
    socket.on('open', () => {});

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);

        if (msg.type === 'hello') {
          // Pair up with adjacent VU
          socket.send(JSON.stringify({ type: 'queue', tc: '5+3' }));
        } else if (msg.type === 'game_state' && msg.game?.status === 'active') {
          gameId = msg.game.id;
          playerColor = msg.game.you;
          currentPly = msg.game.moves.length;

          // If White, initiate first move
          if (playerColor === 'white' && currentPly === 0) {
            lastMoveSendTime = Date.now();
            socket.send(JSON.stringify({
              type: 'move',
              gameId,
              move: { from: movesSeq[0].from, to: movesSeq[0].to },
            }));
          }
        } else if (msg.type === 'move') {
          if (lastMoveSendTime > 0 && msg.move?.from === movesSeq[currentPly]?.from) {
            const rtt = Date.now() - lastMoveSendTime;
            moveSubmissionLatency.add(rtt);
            moveSuccessRate.add(1);
            lastMoveSendTime = 0;
          }
          currentPly = msg.ply;

          // If it is now our turn to move
          if (currentPly < movesSeq.length) {
            const nextMove = movesSeq[currentPly];
            if (nextMove.side === playerColor) {
              socket.setTimeout(() => {
                lastMoveSendTime = Date.now();
                socket.send(JSON.stringify({
                  type: 'move',
                  gameId,
                  move: { from: nextMove.from, to: nextMove.to },
                }));
              }, 200);
            }
          }
        } else if (msg.type === 'game_over') {
          completedGames.add(1);
          socket.setTimeout(() => socket.close(1000), 500);
        } else if (msg.type === 'move_rejected') {
          moveSuccessRate.add(0);
        }
      } catch {
        /* pass */
      }
    });

    socket.setTimeout(() => socket.close(1000), 60000);
  });
}
