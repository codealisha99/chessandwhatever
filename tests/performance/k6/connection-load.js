import http from 'k6/http';
import ws from 'k6/ws';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws';

const wsHandshakeTrend = new Trend('ws_handshake_duration', true);
const wsPingPongRtt = new Trend('ws_ping_pong_rtt', true);
const wsConnectionErrors = new Rate('ws_connection_errors');
const wsUnexpectedDisconnects = new Counter('ws_unexpected_disconnects');
const wsConnectedCount = new Counter('ws_connected_total');

// Load provisioned tokens
const tokensData = JSON.parse(open('./tokens.json'));

export const options = {
  scenarios: {
    connection_ramp: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '15s', target: 25 },
        { duration: '20s', target: 50 },
        { duration: '30s', target: 100 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    ws_connection_errors: ['rate<0.02'],
    ws_handshake_duration: ['p(95)<1500'],
  },
};

export default function () {
  const account = tokensData[__VU % tokensData.length];
  const token = account.token;

  // 1. Get single-use ticket
  const ticketRes = http.post(
    `${BASE_URL}/api/auth/ticket`,
    null,
    {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      timeout: '10s',
    }
  );

  const ticketOk = check(ticketRes, {
    'ticket status is 200': (r) => r.status === 200,
    'has ticket in body': (r) => {
      try {
        return JSON.parse(r.body).data?.ticket !== undefined;
      } catch {
        return false;
      }
    },
  });

  if (!ticketOk) {
    wsConnectionErrors.add(1);
    sleep(1);
    return;
  }

  const ticket = JSON.parse(ticketRes.body).data.ticket;

  // 2. Connect via WebSocket
  const startConnect = Date.now();
  const url = `${WS_URL}?ticket=${ticket}`;

  const res = ws.connect(url, {}, function (socket) {
    wsHandshakeTrend.add(Date.now() - startConnect);
    wsConnectedCount.add(1);
    wsConnectionErrors.add(0);

    socket.on('open', () => {
      // Send regular heartbeat pings
      socket.setInterval(() => {
        const pingTime = Date.now();
        socket.send(JSON.stringify({ type: 'ping', t: pingTime }));
      }, 5000);
    });

    socket.on('message', (data) => {
      try {
        const msg = JSON.parse(data);
        if (msg.type === 'pong') {
          wsPingPongRtt.add(Date.now() - msg.t);
        }
      } catch {
        /* pass */
      }
    });

    socket.on('error', (err) => {
      wsConnectionErrors.add(1);
    });

    socket.on('close', (code) => {
      if (code !== 1000 && code !== 1005) {
        wsUnexpectedDisconnects.add(1);
      }
    });

    // Keep connection alive for 15 seconds per VU iteration
    socket.setTimeout(() => {
      socket.close(1000);
    }, 15000);
  });

  check(res, { 'ws connected successfully': (r) => r && r.status === 101 });
  sleep(1);
}
