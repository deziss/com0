/**
 * stress.js — Com0 Stress Test
 *
 * Pushes the message-send endpoint to its limits to determine the maximum
 * sustainable throughput and identify the breaking point.
 *
 * Total test duration: ~17 minutes (5m ramp + 10m hold + 2m ramp-down).
 * Threshold: at least 50 000 messages successfully sent over the full run.
 *
 * Run: BASE_URL=https://api.example.com API_KEY=xxx TENANT_ID=t1 k6 run stress.js
 */
import { sleep, check } from 'k6';
import http from 'k6/http';
import { Counter } from 'k6/metrics';

// ---------------------------------------------------------------------------
// Custom metrics
// ---------------------------------------------------------------------------

const messages_sent = new Counter('messages_sent');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE_URL  = __ENV.BASE_URL  || 'http://localhost:3000';
const API_KEY   = __ENV.API_KEY   || '';
const TENANT_ID = __ENV.TENANT_ID || 'test-tenant';

export const options = {
  stages: [
    { duration: '5m',  target: 200 },   // ramp up to peak load
    { duration: '10m', target: 200 },   // hold at peak
    { duration: '2m',  target: 0   },   // ramp down
  ],
  thresholds: {
    http_req_failed: ['rate<0.01'],
    // At least 50 000 messages must be recorded over the full ~17-minute run.
    messages_sent:   ['count>50000'],
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function authHeaders() {
  return {
    'Content-Type': 'application/json',
    'X-API-Key': API_KEY,
  };
}

// Lightweight channel rotation keeps traffic realistic without adding latency.
const CHANNELS = ['email', 'sms', 'push'];

function pickChannel(iteration) {
  return CHANNELS[iteration % CHANNELS.length];
}

function buildPayload(channel) {
  const base = {
    channel,
    tenant_id: TENANT_ID,
  };

  if (channel === 'email') {
    return Object.assign(base, {
      to:      'stress@example.com',
      subject: 'Stress test',
      body:    'Stress test message body.',
    });
  }

  if (channel === 'sms') {
    return Object.assign(base, {
      to:   '+15550009999',
      body: 'Stress test SMS.',
    });
  }

  // push
  return Object.assign(base, {
    device_token: 'stress-test-device-token',
    title:        'Stress test',
    body:         'Stress test push notification.',
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export default function () {
  const channel = pickChannel(__ITER);
  const payload = buildPayload(channel);

  const res = http.post(
    `${BASE_URL}/v1/messages`,
    JSON.stringify(payload),
    {
      headers: authHeaders(),
      tags: { channel, endpoint: 'message_create' },
    },
  );

  const ok = check(res, {
    'message send: status 200/201/202': (r) =>
      r.status === 200 || r.status === 201 || r.status === 202,
  });

  if (ok) {
    // Increment the custom counter only on success so the threshold measures
    // successfully delivered messages, not total attempts.
    messages_sent.add(1);
  }

  // No sleep — we want to maximize throughput while VUs are held at 200.
  // The server's natural response latency provides the pacing.
}
