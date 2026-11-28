import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

const matchmakingTime = new Trend('matchmaking_duration_ms', true);
const matchSuccessRate = new Rate('matchmaking_success_rate');
const matchesFormedCount = new Counter('matches_formed_total');

const tokensData = JSON.parse(open('./tokens.json'));

export const options = {
  scenarios: {
    matchmaking: {
      executor: 'shared-iterations',
      vus: 50,
      iterations: 50,
      maxDuration: '2m',
    },
  },
  thresholds: {
    matchmaking_success_rate: ['rate>0.95'],
    matchmaking_duration_ms: ['p(95)<5000'],
  },
};

export default function () {
  const account = tokensData[__VU % tokensData.length];
  const token = account.token;

  // 1. Obtain single-use ticket
  const ticketRes = http.post(`${BASE_URL}/api/auth/ticket`, null, {
    headers: { Authorization: `Bearer ${token}` },
    timeout: '10s',
  });
  if (ticketRes.status !== 200) {
    matchSuccessRate.add(0);
    return;
  }
  const ticket = JSON.parse(ticketRes.body).data.ticket;

  // 2. Connect and enter queue
  const url = `${WS_URL}?ticket=${ticket}`;
  const startQueueTime = Date.now();

  ws.connect(url, {}, function (socket) {
    socket.on('open', () => {});

    socket.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        if (msg.type === 'hello') {
          // Immediately enter matchmaking queue
          socket.send(JSON.stringify({ type: 'queue', tc: '3+2' }));
        } else if (msg.type === 'game_state' && msg.game?.status === 'active') {
          // Match formed!
          const duration = Date.now() - startQueueTime;
          matchmakingTime.add(duration);
          matchSuccessRate.add(1);
          matchesFormedCount.add(1);

          // Verify invariants
          check(msg.game, {
            'white and black distinct': (g) => g.white.id !== g.black.id,
            'player is assigned color': (g) => g.you === 'white' || g.you === 'black',
          });

          // Conclude match gracefully
          socket.setTimeout(() => {
            if (msg.game.you === 'black') {
              socket.send(JSON.stringify({ type: 'resign', gameId: msg.game.id }));
            }
            socket.close(1000);
          }, 1500);
        }
      } catch {
        /* pass */
      }
    });

    socket.setTimeout(() => {
      socket.close(1000);
    }, 25000);
  });

  sleep(1);
}
