-- Per-provider per-model price + latency cards.
--
-- The LLM gateway picker reads these rows to pick the cheapest /
-- fastest / most-balanced model that satisfies a request's
-- capability constraints (context window, tools, vision, etc.).
-- Rates are denormalised micros-USD per million tokens so we can do
-- cost math in integers and avoid float drift in usage rollups.
-- Latency is a rolling p50 in milliseconds — populated by a
-- background job that aggregates the last 1h of agent_run_steps
-- and writes back here.

CREATE TABLE llm_model_cards (
  id                 UUID         PRIMARY KEY DEFAULT gen_random_uuid(),
  provider           VARCHAR(40)  NOT NULL,
  model_id           VARCHAR(80)  NOT NULL,
  display_name       VARCHAR(120) NOT NULL,
  context_window     INT          NOT NULL,
  -- Capability tags ("chat", "vision", "tools", "json_mode", "fast").
  -- The picker filters candidates by the request's required tags.
  capabilities       TEXT[]       NOT NULL DEFAULT '{}',
  input_micros_per_mtok   BIGINT  NOT NULL,
  output_micros_per_mtok  BIGINT  NOT NULL,
  -- Rolling latency observation. NULL until the aggregator has data.
  p50_latency_ms     INT,
  p95_latency_ms     INT,
  -- Operator can disable a row without dropping it (e.g. provider outage).
  enabled            BOOLEAN      NOT NULL DEFAULT TRUE,
  notes              TEXT,
  updated_at         TIMESTAMPTZ  NOT NULL DEFAULT now(),
  UNIQUE (provider, model_id)
);

CREATE INDEX ix_llm_model_cards_enabled
  ON llm_model_cards (enabled, provider) WHERE enabled = TRUE;

-- Seed rows for the providers wired in the gateway today. Prices are
-- list-price snapshots; the rotation job refreshes them from a config
-- file in production. Latency columns intentionally NULL — the
-- aggregator fills them as real traffic flows.

INSERT INTO llm_model_cards
  (provider, model_id, display_name, context_window, capabilities,
   input_micros_per_mtok, output_micros_per_mtok)
VALUES
  ('anthropic', 'claude-opus-4-7',   'Claude Opus 4.7',   1000000,
   ARRAY['chat','vision','tools','json_mode'], 15000000, 75000000),
  ('anthropic', 'claude-sonnet-4-6', 'Claude Sonnet 4.6', 200000,
   ARRAY['chat','vision','tools','json_mode','fast'], 3000000, 15000000),
  ('anthropic', 'claude-haiku-4-5',  'Claude Haiku 4.5',  200000,
   ARRAY['chat','tools','fast'], 800000, 4000000),
  ('openai',    'gpt-4o',            'GPT-4o',            128000,
   ARRAY['chat','vision','tools','json_mode'], 2500000, 10000000),
  ('openai',    'gpt-4o-mini',       'GPT-4o mini',       128000,
   ARRAY['chat','tools','fast'], 150000, 600000),
  ('google',    'gemini-2.5-pro',    'Gemini 2.5 Pro',    2000000,
   ARRAY['chat','vision','tools','json_mode'], 1250000, 10000000),
  ('mistral',   'mistral-large',     'Mistral Large',     128000,
   ARRAY['chat','tools'], 2000000, 6000000)
ON CONFLICT (provider, model_id) DO NOTHING;
