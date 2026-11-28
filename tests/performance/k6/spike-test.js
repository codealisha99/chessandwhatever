import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Rate } from 'k6/metrics';

const BASE_URL = __ENV.TARGET_URL || 'https://chessandwhatever.codealisha99.workers.dev';

const spikeLatency = new Trend('spike_http_duration', true);
const spikeErrorRate = new Rate('spike_error_rate');

export const options = {
  scenarios: {
    spike: {
      executor: 'ramping-vus',
      startVUs: 10,
      stages: [
        { duration: '10s', target: 10 },
        { duration: '5s', target: 100 },  // sudden 10x spike
        { duration: '20s', target: 100 }, // hold spike
        { duration: '10s', target: 10 },  // recovery
        { duration: '10s', target: 0 },
      ],
      gracefulRampDown: '5s',
    },
  },
  thresholds: {
    spike_error_rate: ['rate<0.05'], // allow max 5% during sudden 10x spike
    spike_http_duration: ['p(95)<1500'],
  },
};

export default function () {
  const res = http.get(`${BASE_URL}/api/health`, { timeout: '10s' });
  const success = check(res, {
    'status is 200': (r) => r.status === 200,
  });

  spikeErrorRate.add(!success);
  spikeLatency.add(res.timings.duration);

  sleep(0.1 + Math.random() * 0.1);
}
