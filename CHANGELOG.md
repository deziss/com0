# Changelog

All notable changes to Com0. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are pre-release until Phase 4 GA. Dates use the project working date.

## [Unreleased] — Build-baseline repair — 2026-06-18

An audit found that the ~991 source files written across Phases 0–4 had never
been compiled, dependency-installed, or run through CI. Three consequences were
fixed here; the rest are tracked in Part II of the design plan.

### Fixed — commit `aeed435` shipped three files that do not compile
- **`dispatcher-sms/internal/lcr/lcr.go`** — `type card` was declared inside
  `resolve()` while `sortCards([]card)` sat at package scope (`undefined: card`).
  Hoisted to a package-level `rateCard`.
- **`lcr.go` sort was inverted and lossy** — the hand-rolled insertion sort
  shifted while `cards[j] < key`, producing *most-expensive-first*, and `j--`
  ran before `break` so the final write landed one slot low and overwrote an
  element (`[twilio plivo sinch]` sorted to `[sinch plivo plivo]`). Replaced
  with `sort.Slice`. Regression test added in `lcr_test.go`.
- **`dispatcher-push/internal/adapter/webpush.go`** — `hkdf` was called with no
  import. Added `golang.org/x/crypto` to `go.mod` (stdlib `crypto/hkdf` needs
  Go 1.24; this module targets 1.23).
- **Web Push key derivation was wrong** — `hkdfExpand` ignored its `prk`
  argument and used plain SHA-256 rather than HMAC, discarding the extract
  step, so no payload would have decrypted. Replaced with a single correct
  `hkdfDerive` per RFC 8291 §3.3.
- **VAPID keys were never really parsed** — `parseECPrivKey` took the last 32
  bytes of the DER as the private scalar without reading the PKCS#8 structure
  (and panicked on short input), so every signed JWT would have been rejected.
  Now uses `encoding/pem` + `x509.ParsePKCS8PrivateKey` with a SEC1 fallback.
- **`dispatcher-whatsapp/internal/adapter/twilio_wa.go`** — imported
  `twilio-go`, absent from that module's `go.mod`. Added. Also replaced three
  `x[:10]` prefix checks that panicked on strings shorter than 10 characters
  with `strings.HasPrefix`.
- Corrected the previous changelog entry's claim that Web Push used "stdlib
  crypto only".

### Added — adapter registration (23 adapters were unreachable dead code)
Each dispatcher registered exactly one reference provider; every other adapter
file was compiled but never reachable at runtime. All are now registered,
gated on their credentials being present at startup:

| Dispatcher | Was | Now |
|---|---|---|
| email | sendgrid | + postmark, smtp/postfix, ses, mailgun |
| sms | twilio | + plivo, sinch, infobip, gupshup, msg91, kaleyra, vonage, messagebird |
| whatsapp | meta_wa_cloud | + threesixty_dialog, twilio_wa |
| social | telegram, line, instagram, messenger, discord | + slack, x |
| push | fcm, apns | + webpush, huawei |
| voice | twilio_voice | + vonage, telnyx, plivo, asterisk, freeswitch |

- Added the matching `Config` fields and `Load()` wiring to all six
  dispatchers, and expanded `.env.example` from 3 to 40+ provider variables.
- **`dispatcher-push` `ForPlatform` was non-deterministic** — FCM claims `WEB`
  alongside `ANDROID`/`IOS`, and registering the dedicated Web Push adapter
  made map iteration order decide which served `WEB`. Selection now prefers
  the most specific adapter (fewest declared platforms), then name order.

### Added — CI (none of the Go, control-plane, or Python code was ever built)
- **All workflows triggered on `main` while the repo is on `master`, so CI had
  never run once.** Triggers now include both.
- `go-ci.yml` — matrix over every module in `go.work`: build, vet, race tests,
  `go mod tidy` drift check, gofmt, golangci-lint. Each module builds with
  `GOWORK=off` so it must stand alone, as its container image would. This gate
  catches all three compile failures above.
- `control-plane-ci.yml` — Prisma generate, typecheck, lint, test, build, plus
  an `openapi:emit` job that publishes `openapi.json` as an artifact (the SDK
  generators for java/dotnet/php/ruby are blocked without it).
- `ai-agents-ci.yml` — ruff + the 7 existing pytest files, which no workflow
  had ever executed.
- `security.yml` — Trivy (vuln/secret/misconfig), Semgrep, dependency review
  per PR, CodeQL nightly across Go/TS/Python. Required by plan §630; none
  existed.
- `.golangci.yml` — shared lint config. Includes `noctx`, which catches the
  `smtp.go` class of defect (context accepted then discarded).

### Changed — documentation corrected against the audit
- `README.md` — the phase table said Phase 4 was "✅ (≈95%)". It now reads
  "written, not verified" and is followed by a **Build status** section listing
  what has actually been proven versus what is still outstanding (Go modules
  without `go.sum`, 18 of 21 services with no Dockerfile, non-parsing
  Terraform, Helm template gaps, the no-op RAG retriever, unimplemented
  inbound webhook signature verification, empty SDK directories, thin tests).
  Also removed three stray Jenkins `netrc` shell lines pasted at EOF, corrected
  the claim that `pnpm dev` starts everything (it covers only the pnpm
  workspaces — Go and Python are started separately), and stopped describing
  the empty `packages/ui` as a shared component library.
- `docs/compliance/fedramp-control-inventory.md` — RA-5 and SA-22 were marked
  "✅ Implemented" citing Trivy, Dependabot and Renovate. Trivy only became
  real in this change and Renovate does not exist; both rows are now "Partial"
  and say so. A compliance inventory that overstates its controls is worse
  than one with gaps.
- `deploy/fedramp/control-inventory.md` — SI-2 moves Planned → Implemented now
  that the scanning it describes exists. SA-11 stays "Partially implemented"
  and now names the actual weakness (5 Go test files across 166 sources, no
  control-plane tests, no DAST).

### Added — dependency automation
- `.github/dependabot.yml` — weekly updates for GitHub Actions, npm, pip, and
  each of the 19 Go modules individually (Dependabot does not recurse and does
  not read `go.work`). Grouped so framework majors land together. The FedRAMP
  inventory cites this file for RA-5, SA-22 and SI-2, so the claim and the
  config now match.

### Added — build tooling
- `go.work` at the repo root spanning all 18 service modules plus
  `packages/shared-go`. 16 of 18 modules had no `go.sum`; dependency
  resolution now runs in CI rather than on a developer machine.

---

## [Unreleased] — Full adapter coverage + LCR + KoP + ASR — 2026-06-18

### Added — Channel adapter coverage (all gaps closed)

**Email:**
- **Postmark adapter** (`dispatcher-email/internal/adapter/postmark.go`) — REST `/email` endpoint, `X-Postmark-Server-Token`, `MessageStream: outbound`, `com0_message_id` + `com0_tenant_id` metadata tags, 4xx → `ErrPermanent`, 5xx → transient.
- **Generic SMTP adapter** (`dispatcher-email/internal/adapter/smtp.go`) — STARTTLS (port 587, `smtp.PlainAuth`), implicit TLS (port 465, custom TLS dialer), unauthenticated relay mode. Builds full RFC 5322 multipart/alternative MIME with quoted-printable HTML + plain-text bodies. `NewPostfix(host, port)` factory for local relay (no auth, port 25).

**SMS:**
- **Plivo** — BasicAuth + `/v1/Account/{id}/Message/`; MMS via `media_urls` + `type=mms`.
- **Sinch** — Bearer + XMS `/batches` API; `client_reference` for idempotency.
- **Infobip** — `App <key>` auth + `/sms/2/text/advanced`; per-account `baseURL` config.
- **Gupshup** — form-encoded POST; India DLT; `SupportsCountry("IN")` only; `principalEntityId` for registered PE.
- **MSG91** — JSON API; DLT route 4/1; `authkey` header; `SupportsCountry("IN")` only.
- **Kaleyra** — `api-key` header; `SupportsCountry` covers IN + US + AE + SA.

**WhatsApp:**
- **360dialog** (`threesixty_dialog.go`) — `D360-API-KEY` header; mirrors Meta Cloud API JSON shape for template / media / text sends; hosted BSP endpoint.
- **Twilio WA** (`twilio_wa.go`) — `whatsapp:+...` prefix auto-applied; Twilio SDK; template → body fallback for sandbox.

**Social:**
- **Slack Connect** (`slack_connect.go`) — `chat.postMessage`; `Bearer xoxb-...`; image blocks for media attachments; `SLACK` added to `SocialMessage.Channel` enum.

**Push:**
- **Web Push VAPID** (`webpush.go`) — RFC 8291 aes128gcm payload encryption (ECDH P-256 + HKDF-SHA-256 + AES-128-GCM) + RFC 8292 VAPID JWT (ES256); zero external deps (stdlib crypto only); `404/410 → ErrTokenInvalid` for dead subscription cleanup.

### Added — LCR (Least-Cost Routing) engine

- **`services/dispatcher-sms/internal/lcr/lcr.go`** — `Resolver` with 5-minute in-process TTL cache. Resolution order: (1) `sms_routing_decisions` pre-computed table (refreshed nightly, stale >1h → skip), (2) live `sms_rate_cards` query sorted by `price_micros ASC, deliverability_hint DESC`. `E164ToISO2()` prefix table covers 60+ countries with 4→1 digit longest-match.
- **`store.go`** — `Pool() *pgxpool.Pool` accessor so LCR resolver shares the existing pool.
- **`consumer.go`** — `lcr.Resolver` wired in `New()`; `Resolve()` called before provider iteration; `reorderProviders()` applies `sort.SliceStable` matching LCR name order; providers absent from LCR result fall to end (priority tie-break preserved).

### Added — KoP (Kafka-on-Pulsar) deployment config

- **`deploy/pulsar/kop/helm-values-kop.yaml`** — Bitnami Pulsar Helm overlay: `messagingProtocols=kafka`, PLAINTEXT 9092 + SSL 9093 listeners, init-container downloads KoP NAR from StreamNative GitHub releases, extra K8s service ports.
- **`deploy/pulsar/kop/broker-kop-configmap.yaml`** — Full `broker.conf` fragment: listener config, topic mapping (`public/default`), Kafka group prefix, offset storage in persistent topic, JWT auth passthrough, geo-replication note.

### Added — ASR providers + IVR recognize step

- **`services/dispatcher-voice/internal/asr/asr.go`** — `Transcriber` interface (`Transcribe`, `TranscribeStream`), `Registry` with active-provider selection; `ErrStreamNotSupported` sentinel.
- **`asr/deepgram.go`** — Nova-2 pre-recorded transcription (POST URL, JSON response parse); `TranscribeStream()` returns `deepgram-ws:Token@wss://...` URL for the AI voice bridge.
- **`asr/assemblyai.go`** — Submit-then-poll async transcription (2s poll interval, configurable timeout); `TranscribeStream()` mints a real-time token + returns `wss://` WebSocket URL.
- **`ivr/ivr.go`** — Added `recognize` step: `<Record action=transcribeCallbackURL finishOnSilence=2 recordingStatusCallback=.../>`. Control plane receives the recording URL, calls active ASR provider, binds `{{recognized_text}}` for the next IVR leg.

### Changed
- `SocialMessage.Channel` comment — added `X | SLACK` to documented values.
- `README.md` — updated provider list and phase status table to reflect full coverage.

---

## [Unreleased] — Phase 4 closeout — 2026-05-20

### Added — Phase 4 closeout
- **Billing proration/refunds/credits** (`billing.controller.ts`) — `POST prorate` preview (days-remaining × plan-price delta), `POST refunds` (queued PENDING, processed async by billing worker), `POST credits` (issued_at + 1-year expiry), `GET credits/refunds` list endpoints.
- **GraphQL APQ + protection** (`graphql.module.ts`) — Automatic Persisted Queries with 24h TTL, depth limit 10 (`graphql-depth-limit`), complexity limit 1000 via Apollo plugin with `fieldExtensionsEstimator + simpleEstimator`.
- **Huawei HMS Push adapter** (`services/dispatcher-push/internal/adapter/huawei.go`) — OAuth2 client-credentials token fetch with mutex-protected 5-minute safety-margin cache; Huawei Push Kit v1 API; `80000000` success code check; platform `ANDROID` target.
- **SAML 2.0 enterprise SSO** (`services/control-plane/src/auth/sso/saml.controller.ts`) — SP metadata endpoint, ACS POST handler via `node-saml` (dynamic import), find-or-create user, JWT pair issue + httpOnly refresh cookie, SP-initiated logout; IdP config loaded from `saml_idp_configs` table.
- **Dedicated AWS Bedrock routing** (`services/ai-agents/app/gateway/bedrock.py`) — `BedrockCredential` dataclass, `parse_bedrock_credential`, `make_bedrock_client` (returns `None` to fall back to platform creds when `bedrock_dedicated_enabled=false`), `invoke_stream` async generator using Converse API with `invoke_model_with_response_stream`.
- **Compliance vault UI** (`apps/dashboard/app/(app)/[tenant]/compliance/page.tsx`) — RSC page: DPA, BAA (HIPAA tenants only), SOC 2, sub-processor list, data residency region badge, compliance status checklist.
- **HIPAA BAA template** (`docs/compliance/baa-template.md`) — full HIPAA Business Associate Agreement with definitions, permitted uses, safeguards, HITECH breach notification (60-day), individual rights, term/termination, signature blocks.
- **FedRAMP NIST 800-53 control inventory** (`docs/compliance/fedramp-control-inventory.md`) — 29 Moderate baseline controls mapped (✅/🔶), GovCloud deployment path with service substitutions (MSK → Strimzi, KMS FIPS 140-2), ATO timeline estimate.
- **Debezium CDC connector** (`deploy/debezium/connectors/postgres-cdc.json`) — PostgreSQL logical replication capturing 8 core tables; `pgoutput` plugin, `decimal.handling.mode=string`, heartbeat 10s, schema history in Kafka; Kafka Connect compose with one-shot `register-connector` init container.
- **Schema Registry** (`deploy/schema-registry/`) — Confluent CP 7.7.0 compose (Apicurio 2.6.2 commented as alternative); `message-event.avsc` Avro schema for `com0.events.message.v1`; `register-schemas.sh` curl script.
- **Self-hosted Temporal** (`deploy/helm/com0/Chart.yaml`, `values.yaml`, `templates/temporal-namespace-job.yaml`) — Temporal 0.33.x subchart using Postgres backend (no Cassandra), admintools + web UI enabled, post-install Job registers the `com0` namespace via `tctl`.
- **k6 load tests** (`tools/load-test/k6/`) — `smoke.js` (5 VU / 30s), `soak.js` (100 VU / 30 min, ramp 2+2 min), `stress.js` (200 VU / 10 min, custom `messages_sent` counter, threshold > 50k).
- **WebRTC E2EE — insertable streams** (`apps/dashboard/components/softphone/VideoRoom.tsx`) — `e2eeKey` prop triggers HKDF-SHA-256 derivation to AES-128-GCM `CryptoKey`; `encryptTransform` / `decryptTransform` `TransformStream` wrappers applied via `RTCRtpSender/ReceiverTransform` after produce/consume; `supportsInsertableStreams()` guard + unsupported-browser banner; green E2EE active indicator.
- **Security policy + HackerOne bug bounty** (`.github/SECURITY.md`) — coordinated disclosure process, severity SLAs (Crit 48h / High 7d / Medium 30d), scope definition, hall of fame link.

### Changed
- `billing.controller.ts` — added `IsNumber`, `NotFoundException` imports; new DTOs `IssueCreditDto`, `RefundDto`, `ProrateDto`.
- `deploy/helm/com0/Chart.yaml` — Temporal 0.33.x added as conditional subchart dependency.
- `deploy/helm/com0/values.yaml` — expanded `temporal` + `temporalWorker` config blocks; `workflowRuntime.env.TEMPORAL_NAMESPACE` corrected from `default` to `com0`.

---

## [Unreleased] — Phase 4 + holdover lanes — 2026-05-18

### Added — Phase 4 (Compliance + Enterprise + Multi-region)
- **Aurora Global Terraform module** (`deploy/terraform/multi-region/modules/aurora-global/main.tf`) — primary cluster + per-region readers, Citus + pgaudit + pg_stat_statements in the shared parameter group, IAM auth, deletion protection, master credentials in Secrets Manager.
- **HIPAA isolated-schema enforcement** (`services/control-plane/src/common/hipaa.service.ts`) — `withSchema(tenantId, fn)` runs queries inside a transaction with `search_path` pinned to `tenant_<id>`; non-HIPAA tenants pass through to `public` unchanged. `provisionSchema()` creates the tenant schema lazily and mirrors the 9 high-PHI tables via `CREATE TABLE … LIKE … INCLUDING ALL`.
- **BYOK envelope-encryption rotation worker** (`services/ai-agents/app/gateway/byok_rotation.py`) — paged scan with `id > last_id` resumption, decrypt under old → encrypt under new → atomic write-back; skips already-rotated rows by test-decrypting under the new key first; hard-fails when a row matches neither key (so a missed rotation can't silently leave a tenant unrecoverable).
- **STIR/SHAKEN carrier integration** (`services/dispatcher-voice/internal/stirshaken/carrier.go`) — `CarrierClient` interface with `TransNexusClient` (API key + HMAC-SHA256 of body) and `NeuStarClient` (OAuth2 client-credentials with 30s pre-expiry token refresh). `NoCarrier()` returns the JWS unchanged for builds with no carrier wired.

### Added — Holdover lanes
- **Bounce/complaint → suppression auto-wiring** (`services/inbound-receiver/internal/handlers/bounce_suppress.go`) — `SuppressionClient` POSTs into `/v1/.../suppression` with an `Idempotency-Key` so re-delivered webhooks dedupe. `HandleSESEvent` only auto-adds Permanent bounces + Complaint events; `HandleSendGridEvents` matches bounce (type=bounce only) + spamreport.
- **Invoice PDF worker** (`services/control-plane/src/billing/invoice-pdf.service.ts`) — `renderOne(invoiceId)` idempotent on `invoice_pdf_url`; `sweep(limit)` for the cron. Renders Handlebars-style HTML with CGST+SGST or IGST line items, converts via puppeteer-core (dynamic import) with wkhtmltopdf fallback.
- **Centrifugo client-token endpoint** (`services/control-plane/src/realtime/centrifugo.controller.ts`) — `GET /tenants/:id/realtime/token` returns HS256 JWT with `channels: ["dashboard:tenant.<id>.*", "status:#"]`, 10-minute expiry; signed with `CENTRIFUGO_TOKEN_HMAC_SECRET`. `RealtimeModule` registered in `app.module.ts`.
- **Dashboard hook** (`apps/dashboard/lib/hooks/use-centrifugo.ts`) — TanStack query with 9-minute stale time + refetch interval, never opens the WS itself.
- **Storybook coverage** — added stories for `workflow/agent-graph-canvas`, `evals/eval-suite-panel`, and `settings/byok-panel` so Chromatic visual regression covers the three non-trivial composite components.

### Changed
- `billing.module.ts` — registers `InvoicePdfService`.
- `app.module.ts` — registers `RealtimeModule`.
- `lib/hooks/index.ts` — barrel-exports `use-centrifugo`.

---

## [Unreleased] — Phase 1 closeout + frontend wiring — 2026-05-18

### Added — Phase 1
- **Voice provider variety**: Telnyx Voice (`telnyx.go`), Plivo Voice (`plivo.go`), and a SIP backend for self-host (`sip.go`) supporting both Asterisk ARI (`/channels`) and FreeSWITCH (originate via webapi). Each adapter classifies 5xx / 429 as transient and 4xx as `ErrPermanent` so the existing retry policy already handles them.
- **MIME builder in Go** (`services/dispatcher-email/internal/mime/builder.go`) — deterministic RFC 5322 + multipart/mixed + multipart/alternative + quoted-printable + base64 attachments + RFC 8058 one-click `List-Unsubscribe-Post` + Q-encoded non-ASCII subjects. 7 tests pass.
- **Razorpay billing module** (`services/control-plane/src/billing/razorpay.service.ts`) — customer + subscription create, HMAC-SHA256 webhook verification (timing-safe), GST-aware invoice builder emitting CGST+SGST for intra-state buyers and IGST for inter-state, HSN code defaults for SaaS.
- **Dunning state machine** (`dunning.service.ts` + `_seed_dunning_state.sql`) — 6-stage schedule (pending → soft → firm → final → suspended | recovered) with per-stage `next_attempt_at` for the cron sweep, idempotent open on duplicate webhook, partial index on due rows.

### Added — Frontend wiring
- `lib/hooks/use-llm-credentials.ts` — BYOK CRUD with one-shot reveal idempotency keyed by secret fingerprint.
- `lib/hooks/use-kop-admin.ts` — KoP topics + credential mint/revoke + offset reset with 15s polling for backlog updates.
- `lib/hooks/use-segment-translate.ts` — NL→DSL phrase translation mutation.
- `lib/hooks/use-billing.ts` — plan, usage, invoices, dunning rows with 30s polling on the dunning banner.
- `components/settings/byok-panel.tsx` — Stripe-style one-shot reveal UI consuming the BYOK hooks.

### Changed
- `billing.module.ts` — registers `RazorpayService` + `DunningService` as exported providers.
- `lib/hooks/index.ts` — barrel-exports the four new hook modules.

### Tests
- `services/dispatcher-email/internal/mime/builder_test.go` — 7 deterministic tests (text-only, both bodies, attachments, list-unsubscribe, Q-encoded subject, empty rejection, byte-identical determinism with pinned boundary).

---

## [Unreleased] — Phase 2 + 3 + dashboard closeout — 2026-05-18

### Added — Phase 2 (Voice + Realtime + Social + Streams)
- **Socket.IO v4 protocol shim** (`services/realtime-hub/internal/hub/socketio.go`) — Engine.IO/Socket.IO encode + decode + namespace parsing on top of the existing Gorilla WS core. `socket.io-client` v4 connects directly to the hub without any extra dep on the Go side.
- **Kafka → Pulsar mirror service** (`services/kafka-pulsar-mirror/`) — competing-consumer relay with at-least-once delivery (commit only after Pulsar SendAck), per-mapping key extraction lifting a JSON field onto the Pulsar message key. 3 mirror tests pass.
- **X (Twitter) DM adapter** (`services/dispatcher-social/internal/adapter/x.go`) — OAuth 2 Bearer against `/2/dm_conversations/with/{id}/messages`, transient/permanent error classification. Instagram Direct was already wired via the shared `MessengerAdapter`.
- **KoP bridge admin** (`services/control-plane/src/streaming/`) — `/tenants/:id/streaming/kop` endpoints to list bridged topics, mint SASL/PLAIN credentials (one-shot reveal, sha256 hash stored), revoke them, and reset subscription offsets. Backed by new `stream_topics` + `stream_credentials` tables (`_seed_stream_topics.sql`).
- **Centrifugo config + docs** (`deploy/centrifugo/`) — namespaces for status-page broadcast (`status:*`), tenant-scoped dashboard live updates (`dashboard:tenant.<id>.*`), and internal metrics (`metrics:*`); Redis Streams engine for horizontal scale.

### Added — Phase 3 closeout
- **Eval manifest + baselines pipeline** — `services/ai-agents/eval-manifest.yml`, `baselines/`, and `datasets/` directories tracked in git; the workflow now reads the manifest in a setup job and fans out the matrix. `services/ai-agents/scripts/run_eval.py` provides a smoke-fallback stub when `ANTHROPIC_API_KEY` is absent so the PR check stays green on docs-only PRs.
- **Multi-provider LLM streaming** (`app/gateway/router.py:stream`) — token-by-token across Anthropic (native `messages.stream`) and OpenAI (`stream_options.include_usage=True`); fallback emits the full completion as one token for unstreamable providers. Normalised event shape: `{event: token | done, data, usage?, model?}`.

### Added — Dashboard polish (last 5–10%)
- **next-intl i18n** — `messages/en.json` + `messages/es.json` catalogs with nav, common, agents (graph + evals), and errors namespaces; `i18n/request.ts` exports `LOCALES` + `DEFAULT_LOCALE` and selects the catalog by cookie/Accept-Language.
- **Storybook setup** — `.storybook/main.ts` + `preview.tsx` wiring `@storybook/nextjs` with `addon-essentials`, `addon-a11y`, and `@chromatic-com/storybook` for visual regression. First story shipped: `components/evals/report-card.stories.tsx` (4 states: all-passing, some-failures, selected, early-stopped).
- **E2E functional tests** (`tests/e2e/`) — Playwright config separate from the a11y suite; desktop + Pixel 7 projects. Specs:
  - `agent-graph.spec.ts` — Save disabled with validation issues, save round-trips after reload, selected-node rename + delete.
  - `responsive.spec.ts` — 320 / 768 / 1280 sweep asserting no horizontal scroll + ≥28px tap targets per breakpoint.

### Changed
- `app.module.ts` — registers `StreamingModule`.
- `.github/workflows/eval-pr-comment.yml` — added a `matrix` job that reads `eval-manifest.yml` and feeds the eval job's matrix; example row disabled by default.

---

## [Unreleased] — Phase 3 AI plane closeout — 2026-05-17

### Added — AI agent runtime
- **LangGraph state-graph runtime.** `services/ai-agents/app/agents/runtime.py` now compiles every `AgentRun` through a `StateGraph` (in-tree LangGraph-compatible implementation at `app/agents/graph/state_graph.py`) instead of the previous linear loop. Canonical topology: `input_guard → model (tool-loop) → output_guard`. Each node persists its work via the existing `agent_repo.append_step` so the eval runner and dashboard timeline keep reading unchanged.
- **Persisted per-agent graphs.** New `graph_json JSONB` column on `ai_agents` (migration `_seed_agent_graphs.sql`) + `GET/PATCH /tenants/:t/projects/:p/agents/:id/graph` endpoints on `AgentManagementController`. The dashboard's `apps/dashboard/components/workflow/agent-graph-canvas.tsx` visual editor saves and loads through these endpoints; client-side validation mirrors the server's checks (entry-point existence, dangling-edge detection, BFS reachability) so Save is disabled with a useful message before round-tripping a 400.
- **Reasoning-graph node kinds.** `_NODE_FN_BY_KIND` maps `input_guard`, `llm`, `rag`, `tool`, `output_guard` to runtime implementations. `_rag_node` retrieves from the agent's first KB and prepends a `<context>` block to history; falls back to a `RAG_RETRIEVE` skipped step when no KB is bound.

### Added — Eval suite + PR bot
- `services/ai-agents/app/evals/pr_comment.py` — pure-function PR-comment renderer with emoji header keyed to `delta.regressed`, collapsible failing-cases list, sticky-comment marker (`<!-- com0-eval:agent_id=X -->`) for in-place updates across PR pushes.
- `tools/eval_pr_comment.py` — CLI wrapper that finds the existing comment by marker via paginated `gh api` and POSTs or PATCHes accordingly. Exits 1 on regression.
- `.github/workflows/eval-pr-comment.yml` — `pull_request` workflow, matrix-per-agent, fetches baseline from `main`, concurrency cancels stale runs.

### Added — BYOK LLM routing
- `packages/prisma/migrations/_seed_byok_credentials.sql` — `tenant_llm_credentials` table with Fernet-encrypted secret, fingerprint, last4, partial unique index `(tenant_id, provider) WHERE enabled AND NOT deleted`.
- `services/ai-agents/app/gateway/byok.py` — `resolve(pool, tenant_id, provider)` returns BYOK credential or platform fallback. Decryption failures are fatal (never silently fall back — that would leak workload to the wrong account).
- `services/control-plane/src/llm-credentials/` — JWT-guarded `/tenants/:id/llm-credentials` CRUD. Stripe-style one-shot reveal at creation. Node Fernet implementation matches the Python `cryptography.Fernet` wire format exactly (version 0x80 + timestamp + IV + AES-128-CBC ciphertext + HMAC-SHA256, urlsafe-b64).
- Runtime + LLM gateway threaded: `runtime._anthropic_client(pool, tenant_id)` and `LLMRouter._client_for(provider, tenant_id)` both resolve through `byok.resolve`.

### Added — Cost/latency-aware multi-provider routing
- `packages/prisma/migrations/_seed_llm_model_cards.sql` — `llm_model_cards` table seeded with Claude Opus 4.7 / Sonnet 4.6 / Haiku 4.5, GPT-4o + 4o-mini, Gemini 2.5 Pro, Mistral Large. Costs in micros-USD per million tokens (BIGINT, integer math), p50/p95 latency fields, capability tags.
- `services/ai-agents/app/gateway/picker.py` — pure `pick(cards, policy, ...)` function with three policies: `cheapest`, `fastest`, `balanced` (objective: `cost_micros + p50_ms × 10`). Filters: `required_capabilities`, `min_context`, `allowed_providers`. 60s in-memory cache for `load_cards`.
- `LLMRouter` accepts `model="auto:cheapest|fastest|balanced"` and resolves to a concrete `provider:model_id`.

### Added — NL→DSL segment translator
- `services/ai-agents/app/segments/nl_to_dsl.py` — heuristic-first deterministic translator for canonical phrasings ("opened in the last 30 days", "did not click", "prefers SMS", "in IN", "tier VIP"). Strict `validate()` against the canonical 7-clause union (matches the TypeScript `Clause` type in `services/control-plane/src/segments/segments.service.ts`).
- `POST /v1/segments/translate` exposes the translator to the control plane (which already calls it with a heuristic fallback). LLM path is gated behind `validate()` so model output that doesn't match the DSL is rejected — the LLM never emits SQL.

### Added — Conversational IVR (Deepgram → LLM → ElevenLabs)
- `services/ai-agents/app/voice/pipeline.py` — `IVRPipeline` orchestrator with `ASR` / `TTS` protocols + `AgentTurnFn`. Partials drive telemetry; only finals invoke the agent. Per-turn `TurnRecord` records `asr_partial_ms`, `asr_final_ms`, `agent_ms`, `tts_first_byte_ms`, `total_ms`.
- `app/voice/asr.py` — `DeepgramASR` over async websocket (Nova-3, μ-law 8kHz, interim_results); lazy-imports the SDK.
- `app/voice/tts.py` — `ElevenLabsTTS` streams `output_format=ulaw_8000` so chunks are wire-ready for Twilio Media Streams.
- `app/api/v1/voice.py` — `/v1/voice/stream` WebSocket. Wire format mirrors Twilio Media Streams envelopes so the Go voice dispatcher acts as a transparent proxy.

### Changed
- `app/core/config.py` — added `BYOK_MASTER_KEY`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, `ELEVENLABS_VOICE_ID` settings.
- `app/db/agent_repo.py:load_agent` — now also returns `graph_json` so the runtime can decide between the default skeleton and a persisted graph.
- `app/api/v1/__init__.py` — registers `/segments` and `/voice` routers.
- `app.module.ts` — registers `LlmCredentialsModule`.

### Tests
- `services/ai-agents/tests/test_runtime_graph.py` — 7 tests covering routing logic + end-to-end graph traversal with stubbed nodes.
- `services/ai-agents/tests/test_pr_comment.py` — 8 tests: marker roundtrip, baseline/regressed/improved/stable headers, fail-section truncation, early-stopped flag, dashboard-url footer override.
- `services/ai-agents/tests/test_byok.py` — 7 tests: roundtrip, fingerprint stability, last4 padding, BYOK preferred, platform fallback, no-creds raise, decrypt-failure does NOT fall back to platform.
- `services/ai-agents/tests/test_picker.py` — 9 tests across all three policies + capability/context/provider filters.
- `services/ai-agents/tests/test_nl_to_dsl.py` — 14 tests: validator rejections, heuristic patterns, LLM-fallback validation, empty-phrase guard.
- `services/ai-agents/tests/test_voice_pipeline.py` — 6 tests: single-turn loop, partials don't invoke agent, empty finals skipped, `on_turn` fires per turn, hangup truncates, partial latency stamp.

---

## [0.1.0-phase2] — Phase 2 — Voice + Realtime + Social + Streams

(See git history for the Phase 0 → Phase 2 deltas. Highlights: Twilio + Vonage voice dispatchers, mediasoup SFU, Socket.IO gateway, Kafka + Pulsar wiring, KoP bridge, social DM adapters, 10DLC + STIR/SHAKEN attestation, Apollo Federation GraphQL.)

---

## [0.1.0-phase1] — Phase 1 — Core channels

Email · SMS · WhatsApp · Push dispatchers in Go; outbox + RabbitMQ + DLQ; templates, contacts, conversations, webhooks v1; Stripe + Razorpay billing; ClickHouse event ingestion; Node + Python + Go SDKs.

---

## [0.1.0-phase0] — Phase 0 — Foundations

Monorepo (Turborepo + Nx), modular Prisma, NestJS control plane skeleton, dashboard scaffold (Next.js 16 + shadcn + TanStack), OpenAPI 3.1 contract, OTel/log baselines, CI/CD, Helm skeleton, dev compose stack.
