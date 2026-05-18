/**
 * smoke.js — Com0 Smoke Test
 *
 * Quick sanity check: small load, short duration, strict thresholds.
 * Run: BASE_URL=https://api.example.com API_KEY=xxx TENANT_ID=t1 k6 run smoke.js
 */
import { sleep, check } from 'k6';
import http from 'k6/http';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const BASE_URL  = __ENV.BASE_URL  || 'http://localhost:3000';
const API_KEY   = __ENV.API_KEY   || '';
const TENANT_ID = __ENV.TENANT_ID || 'test-tenant';

export const options = {
  vus:      5,
  duration: '30s',
  thresholds: {
    http_req_failed:               ['rate<0.01'],
    http_req_duration:             ['p(95)<500'],
    'http_req_duration{endpoint:message_create}': ['p(95)<500'],
    'http_req_duration{endpoint:usage}':           ['p(95)<500'],
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function authHeaders(extraHeaders) {
  return Object.assign(
    { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
    extraHeaders,
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export default function () {
  // --- POST /v1/messages (email send) ---
  const messagePayload = JSON.stringify({
    channel:   'email',
    tenant_id: TENANT_ID,
    to:        'smoke@example.com',
    subject:   'Smoke test message',
    body:      'This is an automated smoke test.',
  });

  const msgRes = http.post(
    `${BASE_URL}/v1/messages`,
    messagePayload,
    {
      headers: authHeaders(),
      tags:    { endpoint: 'message_create' },
    },
  );

  check(msgRes, {
    'message create: status is 200/201/202': (r) =>
      r.status === 200 || r.status === 201 || r.status === 202,
    'message create: response time < 500ms': (r) => r.timings.duration < 500,
    'message create: has id field': (r) => {
      try {
        const body = JSON.parse(r.body);
        return Boolean(body && body.id);
      } catch {
        return false;
      }
    },
  });

  sleep(0.5);

  // --- GET /v1/tenants/<tenant>/usage ---
  const usageRes = http.get(
    `${BASE_URL}/v1/tenants/${TENANT_ID}/usage`,
    {
      headers: authHeaders(),
      tags:    { endpoint: 'usage' },
    },
  );

  check(usageRes, {
    'usage: status is 200': (r) => r.status === 200,
    'usage: response time < 500ms': (r) => r.timings.duration < 500,
  });

  sleep(0.5);
}
