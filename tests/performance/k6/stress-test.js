import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';

const stressLatency = new Trend('stress_http_duration', true);
const stressErrorRate = new Rate('stress_error_rate');

export const options = {
  scenarios: {
    stress: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '15s', target: 50 },
        { duration: '20s', target: 100 },
        { duration: '20s', target: 150 },
        { duration: '20s', target: 200 },
        { duration: '20s', target: 250 },
        { duration: '15s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    stress_error_rate: ['rate<0.10'],
    stress_http_duration: ['p(95)<2000'],
  },
};

export default function () {
  const endpoints = [
    `${BASE_URL}/api/health`,
    `${BASE_URL}/api/games/live`,
  ];
  const url = endpoints[Math.floor(Math.random() * endpoints.length)];
  const res = http.get(url, { timeout: '10s' });
  const success = check(res, {
    'status is 200': (r) => r.status === 200,
  });

  stressErrorRate.add(!success);
  stressLatency.add(res.timings.duration);

  sleep(0.1 + Math.random() * 0.15);
}
