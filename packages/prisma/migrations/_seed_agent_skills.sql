-- AI agent skill marketplace.
--
-- prompt-library stores reusable prompts; this is the *callable*
-- catalog. A "skill" is a named tool the agent can invoke: web search,
-- internal-only RAG over the tenant's KB, OpenAPI-bound REST call,
-- custom MCP tool, or a built-in helper (lookup contact, send message,
-- escalate).
--
-- Skills are publishable: a tenant builds a skill, the platform team
-- can promote it to the global catalog. Installed skills are bound to
-- specific agents with per-install policy (rate limits, allowed scopes).

CREATE TABLE IF NOT EXISTS agent_skills (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- NULL tenant = global catalog (vetted, ships with platform).
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL,
    description     TEXT NOT NULL,
    -- 'BUILTIN' (platform code), 'OPENAPI' (REST tool from a spec),
    -- 'MCP' (external Model Context Protocol server),
    -- 'WEB_SEARCH', 'RAG', 'TENANT_TOOL' (custom function).
    kind            TEXT NOT NULL CHECK (kind IN ('BUILTIN','OPENAPI','MCP','WEB_SEARCH','RAG','TENANT_TOOL')),
    -- JSON Schema describing the tool input arguments. Used by the
    -- runtime to enforce LLM-emitted args.
    input_schema    JSONB NOT NULL,
    output_schema   JSONB,
    -- For OPENAPI: { specRef, operationId }. For MCP: { serverUrl, toolName }.
    -- For WEB_SEARCH: { engine }. For RAG: { collectionId }.
    config          JSONB NOT NULL DEFAULT '{}',
    -- Visibility in the marketplace.
    visibility      TEXT NOT NULL DEFAULT 'PRIVATE'
        CHECK (visibility IN ('PRIVATE','TENANT','GLOBAL_PENDING','GLOBAL')),
    -- Semver-style; bump on breaking schema changes.
    version         TEXT NOT NULL DEFAULT '1.0.0',
    -- Approximate cost per invocation in millicents. Drives the
    -- agent-cost-attribution dashboard.
    avg_cost_millicents BIGINT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (tenant_id, slug)
);

CREATE INDEX IF NOT EXISTS agent_skills_visibility_idx
    ON agent_skills (visibility) WHERE visibility IN ('GLOBAL','TENANT');
CREATE INDEX IF NOT EXISTS agent_skills_tenant_idx
    ON agent_skills (tenant_id) WHERE tenant_id IS NOT NULL;

-- Installations: which skills are wired to which agent.
CREATE TABLE IF NOT EXISTS agent_skill_installs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    agent_id        UUID NOT NULL,
    skill_id        UUID NOT NULL REFERENCES agent_skills(id) ON DELETE CASCADE,
    -- Per-install policy: rate limits, allowed call args (regex on a
    -- field), max cost per agent-run.
    policy          JSONB NOT NULL DEFAULT '{}',
    enabled         BOOLEAN NOT NULL DEFAULT TRUE,
    installed_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    installed_by    UUID,
    UNIQUE (agent_id, skill_id)
);

CREATE INDEX IF NOT EXISTS agent_skill_installs_agent_idx
    ON agent_skill_installs (agent_id, enabled);

-- Usage counters per (install, day) — drives the per-skill cost +
-- success-rate tile on the agent dashboard.
CREATE TABLE IF NOT EXISTS agent_skill_usage_daily (
    install_id      UUID NOT NULL REFERENCES agent_skill_installs(id) ON DELETE CASCADE,
    day             DATE NOT NULL,
    invocations     INTEGER NOT NULL DEFAULT 0,
    errors          INTEGER NOT NULL DEFAULT 0,
    cost_millicents BIGINT NOT NULL DEFAULT 0,
    avg_latency_ms  INTEGER,
    PRIMARY KEY (install_id, day)
);
