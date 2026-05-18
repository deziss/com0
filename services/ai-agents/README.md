# com0-ai-agents

Python AI plane. FastAPI service that hosts the LLM gateway, agent runtime, RAG, eval suite, NL→DSL segment translator, and conversational IVR pipeline.

## Layout

```
app/
├── api/v1/             # FastAPI routers — /llm, /agents, /rag, /evals, /segments, /voice
├── agents/             # Agent runtime + LangGraph-style state graph + tool registry
│   ├── runtime.py      # AgentRun executor — compiles a StateGraph per run
│   └── graph/          # In-tree LangGraph-compatible primitives
├── evals/              # Dataset / Judge / Runner / Report / PR-comment renderer
├── gateway/            # LLM router + BYOK resolver + cost/latency picker
├── guardrails/         # Input + output checks (PII, prompt injection, secrets)
├── rag/                # KB ingestion + retriever (Qdrant / pgvector)
├── segments/           # NL→DSL segment translator
└── voice/              # Conversational IVR: Deepgram ASR + ElevenLabs TTS
```

## Endpoints

| Path | Use |
|------|-----|
| `POST /v1/llm/complete` | Direct chat-completion. Accepts `model="provider:id"` or `model="auto:<policy>"`. |
| `POST /v1/agents/invoke` | Run an agent end-to-end; returns a run id. |
| `POST /v1/rag/ingest` | Ingest a document into a knowledge base. |
| `POST /v1/evals/runs` | Run an eval suite against an agent. |
| `POST /v1/segments/translate` | NL phrase → filter DSL clause. |
| `WS   /v1/voice/stream` | Twilio Media Streams–compatible IVR bridge. |

## Agent runtime — state graph

Every `AgentRun` flows through a compiled `StateGraph`:

```
START → input_guard → model ⇄ model (tool-loop)
                          └──→ output_guard → END
```

- `input_guard` — runs `guardrails.check_input` (prompt-injection, PII redaction, oversize). Blocks short-circuit to END as `FAILED` with reason `guardrail_blocked`.
- `model` — one Anthropic turn (provider routing pluggable). Tool calls dispatch inline; conditional edge loops back until the model emits a final answer or the iteration cap fires.
- `output_guard` — runs `guardrails.check_output` (leaked secrets, Luhn-valid PAN, disallowed tool references). Blocked outputs are replaced with `"Response withheld by output guardrails."`.

When `ai_agents.graph_json` is non-null we honor the dashboard-saved topology instead of the default skeleton. The visual editor lives at `apps/dashboard/components/workflow/agent-graph-canvas.tsx` and saves through `PATCH /tenants/:t/projects/:p/agents/:id/graph`.

## BYOK LLM routing

`app/gateway/byok.py` resolves a tenant's envelope-encrypted (Fernet) provider key at call time and falls back to the platform key when no BYOK row exists. Decryption failures are fatal: we never silently fall back to a platform key on a tenant row, because that would route a tenant's workload onto the wrong account.

Set `BYOK_MASTER_KEY` (base64-encoded 32-byte Fernet key) to enable. In production this is fetched from AWS KMS / GCP KMS / Vault and rotated by a background worker.

## Cost / latency picker

`app/gateway/picker.py` resolves `model="auto:cheapest|fastest|balanced"` against `llm_model_cards`:

| Policy | Objective |
|--------|-----------|
| `cheapest` | estimated cost (input + output micros) |
| `fastest`  | p50 latency, ignoring price |
| `balanced` | `cost_micros + p50_ms × 10` — 1000ms ≈ $0.01 penalty |

Filters: `required_capabilities`, `min_context`, `allowed_providers`.

## Eval suite

`app/evals/` ships `Dataset`, `Judge`, `EvalRunner`, `Report`, `RegressionDelta`. Reports persist in `agent_eval_reports`; the dashboard reads them at `apps/dashboard/components/evals/eval-suite-panel.tsx`.

PR comment bot — `.github/workflows/eval-pr-comment.yml` runs the suite on PR and posts a sticky comment (`<!-- com0-eval:agent_id=... -->`) that edits in place across pushes. Regression (`newly_failing > 0` OR `pass_rate_delta < -1pp`) fails the check.

## Conversational IVR

`app/voice/pipeline.py` orchestrates:

```
inbound μ-law frames → Deepgram (Nova-3, interim_results)
                         │ partials → telemetry only
                         │ final    → agent_turn(text)
                         ▼
                     ElevenLabs (eleven_turbo_v2_5, output_format=ulaw_8000)
                         │
                         ▼
                     outbound μ-law frames → caller
```

The WebSocket at `/v1/voice/stream` speaks Twilio Media Streams JSON envelopes so the Go voice dispatcher can act as a transparent proxy.

## Local dev

```bash
cd services/ai-agents
uv sync   # or pip install -e .
uvicorn app.main:app --reload --port 5000
```

Env vars are documented in `app/core/config.py`. At minimum set `DATABASE_URL`, `RABBITMQ_URL`, and one LLM provider key (`ANTHROPIC_API_KEY` is the default).

## Tests

```bash
pytest services/ai-agents/tests -q
```

The suite is hermetic — no network, no DB. Concrete provider clients (Anthropic, OpenAI, Deepgram, ElevenLabs, asyncpg pool) are exercised through protocol stubs in `tests/`.
