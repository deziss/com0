-- AI agents: config + runtime tables.
--
-- ai_agents: what an agent IS (model, system prompt, tools, KB refs).
-- agent_versions: immutable config snapshots; active_version_id points at live.
-- agent_runs: one row per invocation — status filled in by AI plane via Kafka.
-- agent_run_steps: individual LLM turns + tool calls within a run.

CREATE TABLE IF NOT EXISTS ai_agents (
  id                UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         UUID          NOT NULL,
  project_id        UUID          NOT NULL,
  name              VARCHAR(120)  NOT NULL,
  description       TEXT,
  model             VARCHAR(80)   NOT NULL DEFAULT 'claude-sonnet-4-6',
  system_prompt     TEXT,
  allowed_tools     TEXT[]        NOT NULL DEFAULT '{}',
  guardrail_json    JSONB         NOT NULL DEFAULT '{}',
  graph_json        JSONB,
  active_version_id UUID,
  enabled           BOOLEAN       NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at        TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS ai_agents_tenant_project_idx ON ai_agents (tenant_id, project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS ai_agents_tenant_project_enabled_idx ON ai_agents (tenant_id, project_id, enabled) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_versions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id    UUID        NOT NULL REFERENCES ai_agents(id) ON DELETE CASCADE,
  version     INT         NOT NULL,
  config_json JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agent_id, version)
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 
        FROM information_schema.table_constraints 
        WHERE constraint_name = 'fk_agent_active_version' 
          AND table_name = 'ai_agents'
    ) THEN
        ALTER TABLE ai_agents
          ADD CONSTRAINT fk_agent_active_version
            FOREIGN KEY (active_version_id)
            REFERENCES agent_versions(id)
            DEFERRABLE INITIALLY DEFERRED;
    END IF;
END
$$;

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_runs (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        UUID        NOT NULL,
  project_id       UUID        NOT NULL,
  agent_id         UUID        NOT NULL,
  agent_version_id UUID,
  conversation_id  UUID,
  trigger_source   VARCHAR(40) NOT NULL DEFAULT 'api',
  trigger_json     JSONB       NOT NULL DEFAULT '{}',
  status           VARCHAR(20) NOT NULL DEFAULT 'RUNNING'
                               CHECK (status IN
                                 ('RUNNING','AWAITING_HUMAN','COMPLETED','FAILED')),
  error_message    TEXT,
  tokens_used      INT,
  cost_usd         NUMERIC(10,6),
  started_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS agent_runs_tenant_project_started_idx ON agent_runs (tenant_id, project_id, started_at DESC);
-- Quota check: count runs per tenant in a sliding window
CREATE INDEX IF NOT EXISTS agent_runs_tenant_started_idx ON agent_runs (tenant_id, started_at DESC);
CREATE INDEX IF NOT EXISTS agent_runs_agent_started_idx ON agent_runs (agent_id, started_at DESC);

-- ------------------------------------------------------------------ --

CREATE TABLE IF NOT EXISTS agent_run_steps (
  id           UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       UUID        NOT NULL REFERENCES agent_runs(id) ON DELETE CASCADE,
  index        INT         NOT NULL,
  kind         VARCHAR(40) NOT NULL,
  input_json   JSONB       NOT NULL DEFAULT '{}',
  output_json  JSONB,
  started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at TIMESTAMPTZ,
  UNIQUE (run_id, index)
);

CREATE INDEX IF NOT EXISTS agent_run_steps_run_index_idx ON agent_run_steps (run_id, index ASC);
