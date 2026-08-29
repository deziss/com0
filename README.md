# Com0

> Universal Enterprise Communication Platform — email, SMS, WhatsApp, RCS, voice/IVR, push, in-app chat, social DMs, with native AI agents, multi-tenant projects, subscription billing, and full SDK/API/GraphQL/streaming surface.

A polyglot, multi-tenant comms platform competitive with Twilio + MessageBird + Sinch on the API surface, ahead on AI-native features, and self-hostable via a single Helm chart.

---

## Stack at a glance

| Layer | Tech |
|-------|------|
| Control plane | NestJS 11 + TypeScript 5.7 + Prisma 5 + Postgres 16 (Citus) |
| Data plane (workers) | Go 1.23 — one dispatcher per channel |
| AI plane | Python 3.12 + FastAPI + LangGraph + Pydantic AI + Langfuse |
| Realtime | Go (Gorilla WS) + Socket.IO gateway + Redis adapter |
| WebRTC | mediasoup SFU + coturn TURN/STUN |
| Realtime DB sync | Supabase Realtime (open-source) + ElectricSQL |
| Work queues | RabbitMQ |
| Event log | Apache Kafka + Schema Registry |
| Geo-replicated streams | Apache Pulsar (with KoP Kafka bridge for customers) |
| Lightweight pub/sub | NATS JetStream |
| Cache / rate-limit | Redis 7 |
| Analytics / CDR | ClickHouse 24 |
| Search / logs | OpenSearch 2 |
| Object storage | S3 / MinIO |
| Vector DB | Qdrant (start with pgvector) |
| API surfaces | REST (OpenAPI 3.1) + GraphQL (Apollo Federation) + gRPC + SSE + Webhooks |
| Frontend | Next.js 16 (App Router) + Tailwind v4 + shadcn/ui + TanStack Query/Table/Form + Zustand + GraphQL Codegen |
| Edge | Kong API gateway |
| Workflows | Temporal.io |
| Observability | OpenTelemetry → Tempo + Loki + Prometheus + Grafana |

---

## Repository layout

```
com0/
├── apps/
│   ├── dashboard/        # Next.js 16 dashboard
│   ├── docs/             # public docs site
│   └── status/           # public status page
├── services/
│   ├── control-plane/    # NestJS REST + GraphQL API
│   ├── ai-agents/        # Python AI plane
│   ├── dispatcher-*/     # Go channel workers
│   ├── inbound-receiver/ # Go webhook ingress
│   ├── realtime-hub/     # Go Socket.IO + WebSocket
│   ├── webhook-pump/     # Go outbound webhook delivery
│   ├── conversation/     # Go conversation/threading service
│   └── number-manager/   # Go phone-number lifecycle
├── packages/
│   ├── proto/            # Protobuf (gRPC) contracts
│   ├── prisma/           # Modular schema + generated client
│   ├── shared-ts/        # Shared TS types/utilities
│   ├── shared-go/        # Shared Go libraries
│   ├── ui/               # (empty — dashboard currently owns its components)
│   └── eslint-config/    # Lint config
├── sdks/                 # Per-language SDKs
├── deploy/
│   ├── helm/             # Self-host Helm chart
│   ├── terraform/        # SaaS infrastructure
│   └── docker/           # Local dev compose stack
└── tools/                # OpenAPI codegen, k6 load tests
```

---

## Local development

### Prerequisites

- Docker 24+ and Docker Compose v2
- Node.js 20.11+
- pnpm 9+
- Go 1.23+
- Python 3.12+ + uv (or pip)
- Buf CLI (for proto codegen)

### Bootstrap

```bash
# 1. Start the dev infrastructure (Postgres, Redis, RabbitMQ, Kafka, Pulsar,
#    ClickHouse, MinIO, OpenSearch, Mailhog, Jaeger, coturn)
pnpm stack:up

# 2. Copy env template
cp .env.example .env

# 3. Install JS/TS dependencies
pnpm install

# 4. Build modular Prisma schema and generate client
pnpm prisma:generate

# 5. Run migrations
pnpm prisma:migrate

# 6. Start the JS/TS workspaces (dashboard, docs, status, control-plane)
pnpm dev
```

`pnpm dev` covers the pnpm workspaces only. The Go dispatchers and the Python
AI plane are separate toolchains and are started on their own:

```bash
# Go services — each is its own module; go.work ties them together for
# editor/tooling purposes.
cd services/dispatcher-sms && go mod download && go run ./cmd

# Python AI plane
cd services/ai-agents && uv sync && uv run uvicorn app.main:app --reload --port 5000
```

### Service URLs (local)

| Service | URL |
|---------|-----|
| Dashboard | http://localhost:3001 |
| Docs | http://localhost:3002 |
| API (REST + GraphQL) | http://localhost:3000 |
| GraphQL Playground | http://localhost:3000/graphql |
| Realtime hub | ws://localhost:4000 |
| AI plane | http://localhost:5000 |
| RabbitMQ UI | http://localhost:15672 (com0 / com0) |
| Kafka UI | http://localhost:8090 |
| Pulsar admin | http://localhost:8080 |
| ClickHouse | http://localhost:8123 |
| MinIO console | http://localhost:9001 (com0minio / com0minio) |
| OpenSearch | http://localhost:9200 |
| Mailhog | http://localhost:8025 |
| Jaeger UI | http://localhost:16686 |
| Grafana | http://localhost:3500 (admin / admin) |

---

## Architecture overview

See [the design plan](../../.claude/plans/create-new-project-com0-sorted-steele.md) for the full architectural rationale, channel-by-channel breakdown, AI plane design, billing model, compliance design, and 48-week phased delivery roadmap.

Quick mental model:

```
[ Dashboard / Customer SDK ]
              │
              ▼
[ Kong gateway: REST · GraphQL · gRPC-Web · Socket.IO · SSE ]
              │
   ┌──────────┼──────────┐
   ▼          ▼          ▼
Control    AI plane   Data plane
plane      (Python)   (Go workers, one per channel)
(NestJS)
              │
              ▼
[ RabbitMQ · Kafka · Pulsar · NATS · Redis ]
              │
              ▼
[ Postgres · ClickHouse · OpenSearch · S3 · Qdrant ]
              │
              ▼
[ Channel providers: Twilio · Vonage · Sinch · Plivo · Infobip · MessageBird · Gupshup · MSG91 · Kaleyra
                   · SendGrid · SES · Mailgun · Postmark · SMTP/Postfix
                   · Meta Cloud API · 360dialog · Twilio WA
                   · Google RBM · FCM · APNs · HMS · VAPID Web Push
                   · Telegram · LINE · Messenger · Instagram · Discord · X · Slack Connect
                   · Deepgram · AssemblyAI (ASR) · ElevenLabs (TTS) ]
```

---

## Project status

| Phase | Target | Status |
|-------|--------|--------|
| 0 — Foundations | Monorepo, auth, RBAC, design system | ✅ |
| 1 — Core channels | Email · SMS · WhatsApp · Push · billing (Stripe + Razorpay + GST + dunning) · usage · webhooks · voice (Twilio · Vonage · Telnyx · Plivo · Asterisk · FreeSWITCH) | ✅ |
| 2 — Voice + Realtime + Social | Voice/IVR · WebRTC SFU · Socket.IO · Kafka↔Pulsar mirror · KoP · GraphQL · social DMs (IG · X · Telegram · LINE · Discord · Slack) · 10DLC/STIR-SHAKEN | ✅ |
| 3 — AI plane + Workflows | LangGraph runtime · RAG · NL→DSL segments · BYOK · auto-routing · streaming · conversational IVR · PR eval bot · Deepgram/AssemblyAI ASR | ✅ |
| 4 — Compliance + Enterprise + Multi-region | HIPAA isolated schemas · BYOK rotation worker · STIR/SHAKEN carriers · Aurora Global Terraform · FedRAMP controls · LCR engine · full adapter coverage | 🔶 written, not verified |

"Status" above tracks whether the **code was written**, not whether it runs.
See the next section for what has actually been proven.

See [`CHANGELOG.md`](CHANGELOG.md) for shipped features and the full design plan for the 48-week roadmap. Beta target: end of Phase 2. GA target: end of Phase 4.

### Build status — read this before trusting the table above

A June 2026 audit found that the feature code was extensive but had never been
compiled, dependency-installed, or run through CI. Every workflow triggered on
`main` while the repo is on `master`, so CI had never executed once. Three
non-compiling Go files had reached the default branch unnoticed.

Fixed since:

- The three compile failures, plus two silent Web Push crypto defects (a key
  schedule that discarded its extract step, and a VAPID parser that never read
  the PKCS#8 structure). See `CHANGELOG.md` → *Build-baseline repair*.
- 23 provider adapters that were compiled but never registered — each
  dispatcher only ever wired one reference provider. Registrations went 8 → 33.
- CI for Go, control-plane, and the Python AI plane, plus Trivy/Semgrep/
  dependency-review/CodeQL. Branch triggers corrected.

Still outstanding — tracked as **Part II** of the design plan:

| Area | State |
|---|---|
| Go modules | 16 of 18 have no `go.sum`; resolution now runs in CI, not locally |
| Container images | 2 Dockerfiles exist; 18 of 21 services cannot be built |
| Terraform | `deploy/terraform/multi-region/` does not parse (invalid HCL, missing module) |
| Helm | 8 workloads have values but no template; duplicate `temporal:` key |
| Temporal | absent from both compose files, so `workflow-runtime` has no server |
| RAG | `app/rag/retriever.py` returns `[]` unconditionally |
| Inbound webhooks | SendGrid/Mailgun/SES signature verification not implemented |
| SDKs | java, dotnet, php, ruby, react-native, flutter are empty directories |
| Tests | 5 Go test files across 166 sources; control-plane has none |

Do not treat any channel as production-ready until its dispatcher builds green
in CI and an end-to-end send has been observed.

### AI plane — what's live today

The Phase 3 AI plane is feature-complete on the canonical path:

- **LangGraph-style runtime** — agent runs flow through a compiled state graph (`input_guard → model loop → output_guard`), optionally overridable per agent via a persisted JSON saved in `ai_agents.graph_json`. The dashboard ships a visual editor at `apps/dashboard/components/workflow/agent-graph-canvas.tsx` with client-side validation (entry-point/edge-target/reachability) mirroring the control-plane's `PATCH /agents/:id/graph` rules.
- **Eval suite** — `services/ai-agents/app/evals/` ships `Dataset` / `Judge` / `EvalRunner` / `Report` / `RegressionDelta`. Results persist in `agent_eval_reports`; the dashboard renders them in `components/evals/eval-suite-panel.tsx`. The PR bot at `.github/workflows/eval-pr-comment.yml` + `tools/eval_pr_comment.py` posts a sticky comment per agent per PR and fails the check on regression (`newly_failing > 0` or `pass_rate_delta < -1pp`).
- **BYOK LLM routing** — `services/ai-agents/app/gateway/byok.py` resolves a tenant's envelope-encrypted (Fernet) provider key at call time; falls back to the platform key when no BYOK row exists. CRUD lives at `/tenants/:id/llm-credentials` (Stripe-style one-shot reveal). Decryption failure is fatal — never silently falls back, to prevent cross-tenant leak.
- **Cost/latency-aware routing** — `gateway/picker.py` resolves `model="auto:cheapest|fastest|balanced"` against `llm_model_cards` (seeded with Claude Opus/Sonnet/Haiku, GPT-4o/mini, Gemini 2.5 Pro, Mistral Large). Costs in micros-USD per million tokens, p50/p95 latency, capability allow-list filters.
- **NL→DSL segment translator** — `app/segments/nl_to_dsl.py` + `POST /v1/segments/translate`. Heuristic-first (deterministic for common phrasings), LLM fallback with strict JSON-mode validation. LLM never emits SQL; the control plane is the only place SQL is compiled and parameterised.
- **Conversational IVR** — `app/voice/pipeline.py` orchestrates Deepgram streaming ASR → AgentRuntime → ElevenLabs streaming TTS; `/v1/voice/stream` exposes a Twilio Media Streams–compatible WebSocket so the Go voice dispatcher can act as a transparent proxy. Per-turn latency telemetry (`asr_partial_ms`, `asr_final_ms`, `agent_ms`, `tts_first_byte_ms`).

---

## License

TBD — likely a dual-license: BSL/Elastic for SaaS-competing use, Apache 2.0 for self-host.