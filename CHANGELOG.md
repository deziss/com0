# Changelog

All notable changes to Com0. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions are pre-release until Phase 4 GA. Dates use the project working date.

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
