import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

const errorRate = new Rate('api_error_rate');
const healthLatency = new Trend('api_latency_health', true);
const statsLatency = new Trend('api_latency_stats', true);
const leaderboardLatency = new Trend('api_latency_leaderboard', true);
const liveGamesLatency = new Trend('api_latency_live_games', true);

export const options = {
  scenarios: {
    api_load: {
      executor: 'ramping-vus',
      startVUs: 5,
      stages: [
        { duration: '15s', target: 25 },
        { duration: '30s', target: 50 },
        { duration: '30s', target: 100 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.01'], // <1% errors
    http_req_duration: ['p(95)<500', 'p(99)<1000'], // targets
    api_error_rate: ['rate<0.01'],
  },
};

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';

export default function () {
  const endpoints = [
    { name: 'health', url: `${BASE_URL}/api/health`, metric: healthLatency },
    { name: 'stats', url: `${BASE_URL}/api/stats`, metric: statsLatency },
    { name: 'leaderboard', url: `${BASE_URL}/api/leaderboard`, metric: leaderboardLatency },
    { name: 'live', url: `${BASE_URL}/api/games/live`, metric: liveGamesLatency },
  ];

  // Pick an endpoint randomly or round-robin
  const ep = endpoints[Math.floor(Math.random() * endpoints.length)];
  const res = http.get(ep.url, {
    tags: { endpoint: ep.name },
    timeout: '10s',
  });

  const success = check(res, {
    'status is 200': (r) => r.status === 200,
    'body is json': (r) => {
      try {
        const body = JSON.parse(r.body);
        return body.ok === true || body.status === 'ok' || Array.isArray(body) || body.data !== undefined;
      } catch {
        return false;
      }
    },
  });

  errorRate.add(!success);
  ep.metric.add(res.timings.duration);

  sleep(0.1 + Math.random() * 0.2);
}
