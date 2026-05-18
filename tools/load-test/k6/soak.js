/**
 * soak.js — Com0 Soak Test
 *
 * Sustained load over 34 minutes to surface memory leaks, connection-pool
 * exhaustion, and gradual performance degradation.
 *
 * Run: BASE_URL=https://api.example.com API_KEY=xxx TENANT_ID=t1 k6 run soak.js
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
  stages: [
    { duration: '2m',  target: 100 },   // ramp up
    { duration: '30m', target: 100 },   // hold
    { duration: '2m',  target: 0   },   // ramp down
  ],
  thresholds: {
    http_req_failed:   ['rate<0.01'],
    http_req_duration: ['p(95)<1000', 'p(99)<2000'],
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function authHeaders(extra) {
  return Object.assign(
    { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
    extra,
  );
}

// ---------------------------------------------------------------------------
// Scenarios (cycled per iteration)
// ---------------------------------------------------------------------------

function sendEmailMessage() {
  const res = http.post(
    `${BASE_URL}/v1/messages`,
    JSON.stringify({
      channel:   'email',
      tenant_id: TENANT_ID,
      to:        'soak@example.com',
      subject:   'Soak test — email',
      body:      'Automated soak test message via email.',
    }),
    { headers: authHeaders(), tags: { endpoint: 'message_email' } },
  );

  check(res, {
    'email message: status 200/201/202': (r) =>
      r.status === 200 || r.status === 201 || r.status === 202,
  });
}

function sendSmsMessage() {
  const res = http.post(
    `${BASE_URL}/v1/messages`,
    JSON.stringify({
      channel:   'sms',
      tenant_id: TENANT_ID,
      to:        '+15550001234',
      body:      'Automated soak test message via SMS.',
    }),
    { headers: authHeaders(), tags: { endpoint: 'message_sms' } },
  );

  check(res, {
    'sms message: status 200/201/202': (r) =>
      r.status === 200 || r.status === 201 || r.status === 202,
  });
}

function checkUsage() {
  const res = http.get(
    `${BASE_URL}/v1/tenants/${TENANT_ID}/usage`,
    { headers: authHeaders(), tags: { endpoint: 'usage' } },
  );

  check(res, {
    'usage: status 200': (r) => r.status === 200,
  });
}

function graphqlTenantQuery() {
  const query = `
    query GetTenant($id: String!) {
      tenant(id: $id) {
        id
        name
      }
    }
  `;

  const res = http.post(
    `${BASE_URL}/graphql`,
    JSON.stringify({ query, variables: { id: TENANT_ID } }),
    {
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      tags: { endpoint: 'graphql_tenant' },
    },
  );

  check(res, {
    'graphql tenant: status 200': (r) => r.status === 200,
    'graphql tenant: no errors': (r) => {
      try {
        const body = JSON.parse(r.body);
        return !body.errors;
      } catch {
        return false;
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export default function () {
  const iteration = __ITER % 4;

  switch (iteration) {
    case 0:
      sendEmailMessage();
      break;
    case 1:
      sendSmsMessage();
      break;
    case 2:
      checkUsage();
      break;
    case 3:
      graphqlTenantQuery();
      break;
  }

  sleep(1);
}
