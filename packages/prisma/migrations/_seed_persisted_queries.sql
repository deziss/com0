-- GraphQL persisted query registry.
--
-- Apollo persisted queries are the production-safety pattern: clients
-- send a SHA-256 hash of the query body, the server looks it up by hash
-- and executes the cached document. Two wins:
--
--   1. We can reject any ad-hoc query in production — the surface area
--      is exactly the set of queries the team has registered. Reduces
--      depth/complexity-attack risk to zero for production callers.
--   2. The hash is short — clients send `?extensions=...&hash=...`
--      instead of multi-kb query bodies on every request.
--
-- Registration is per-tenant so a customer's dashboard and our internal
-- admin UI can each have their own catalog. Public marketing site uses
-- a special "PUBLIC" tenant for its anonymous queries.

CREATE TABLE IF NOT EXISTS persisted_queries (
    sha256          TEXT PRIMARY KEY,
    tenant_id       UUID REFERENCES tenants(id) ON DELETE CASCADE,
    -- 'PUBLIC' (anonymous) | 'TENANT' (scoped).
    scope           TEXT NOT NULL CHECK (scope IN ('PUBLIC','TENANT')),
    operation_name  TEXT NOT NULL,
    -- Whole query document. SHA-256 of this UTF-8 body must match the
    -- primary key — enforced in service code at insert time.
    query           TEXT NOT NULL,
    -- Static query analysis snapshot:
    depth           INTEGER NOT NULL,
    complexity_score INTEGER NOT NULL,
    -- Top-level fields requested. Lets the gateway log per-field hit
    -- counts so we can decide what to deprecate.
    selection_set   TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- Client version that originally registered the hash. Helps debug
    -- "this hash isn't recognized" reports.
    client_app      TEXT,
    client_version  TEXT,
    -- 'ACTIVE' (resolves to query) | 'DEPRECATED' (still resolves, but
    -- logs a warning header) | 'REVOKED' (rejects).
    status          TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (status IN ('ACTIVE','DEPRECATED','REVOKED')),
    revocation_reason TEXT,
    last_used_at    TIMESTAMPTZ,
    use_count       BIGINT NOT NULL DEFAULT 0,
    registered_by   UUID,
    registered_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS persisted_queries_tenant_idx
    ON persisted_queries (tenant_id, status);
CREATE INDEX IF NOT EXISTS persisted_queries_status_idx
    ON persisted_queries (status, last_used_at DESC NULLS LAST);
