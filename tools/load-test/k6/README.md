# Com0 k6 Load Tests

Three k6 scripts covering different testing scenarios for the Com0 platform.

## Prerequisites

Install k6 (v0.50+):

```bash
# macOS
brew install k6

# Linux (Debian/Ubuntu)
sudo gpg -k
sudo gpg --no-default-keyring \
  --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 \
  --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install k6

# Docker (no install needed)
docker pull grafana/k6
```

## Environment Variables

| Variable    | Required | Default                 | Description                             |
|-------------|----------|-------------------------|-----------------------------------------|
| `BASE_URL`  | No       | `http://localhost:3000` | Base URL of the Com0 API                |
| `API_KEY`   | Yes      | _(empty)_               | API key for the `X-API-Key` header      |
| `TENANT_ID` | Yes      | `test-tenant`           | Tenant ID used in all requests          |

Export them before running, or pass inline:

```bash
export BASE_URL=https://api.staging.com0.io
export API_KEY=sk-...
export TENANT_ID=acme
```

---

## Scripts

### smoke.js — Smoke Test

**Purpose**: Quick sanity check after a deployment. Verifies that the two most critical endpoints respond correctly under minimal load.

**Profile**: 5 VUs, 30 seconds.

**Endpoints tested**:
- `POST /v1/messages` — email send; asserts status 200/201/202 and `id` in response body.
- `GET /v1/tenants/<TENANT_ID>/usage` — asserts status 200.

**Thresholds**: error rate < 1 %, p95 latency < 500 ms.

```bash
k6 run smoke.js
# or with env vars inline:
k6 run -e BASE_URL=https://... -e API_KEY=sk-... -e TENANT_ID=acme smoke.js
```

---

### soak.js — Soak Test

**Purpose**: Detect slow memory leaks, connection-pool exhaustion, and performance degradation under sustained load.

**Profile**: Ramp 0 → 100 VUs over 2 min, hold for 30 min, ramp down over 2 min (34 min total).

**Endpoints tested** (cycled per iteration):
- `POST /v1/messages` — email
- `POST /v1/messages` — SMS
- `GET /v1/tenants/<TENANT_ID>/usage`
- `POST /graphql` — `tenant(id)` query

**Thresholds**: error rate < 1 %, p95 < 1 000 ms, p99 < 2 000 ms.

```bash
k6 run soak.js
```

---

### stress.js — Stress Test

**Purpose**: Find the throughput ceiling. Measures how many messages can be successfully sent and identifies the point at which the system starts returning errors or slowing down.

**Profile**: Ramp 0 → 200 VUs over 5 min, hold for 10 min, ramp down over 2 min (17 min total).

**Endpoints tested**:
- `POST /v1/messages` — email, SMS, and push (cycled).

**Custom metric**: `messages_sent` — counts only successful sends.

**Threshold**: `messages_sent > 50 000` over the full run (~49 msgs/s sustained).

```bash
k6 run stress.js
```

---

## Running with Docker

```bash
docker run --rm -i \
  -e BASE_URL=http://host.docker.internal:3000 \
  -e API_KEY=sk-... \
  -e TENANT_ID=acme \
  -v "$(pwd)":/scripts \
  grafana/k6 run /scripts/smoke.js
```

## Exporting Results to InfluxDB / Grafana

```bash
k6 run --out influxdb=http://localhost:8086/k6 smoke.js
```

See the [k6 documentation](https://k6.io/docs/results-output/) for other output formats (JSON, CSV, Prometheus, Grafana Cloud).
