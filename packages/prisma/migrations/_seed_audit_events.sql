-- Immutable audit event log with SHA-256 hash chain.
-- Every mutation to tenant data appends a row here. The row_hash column
-- is sha256(prev_hash || canonicalJSON(row)) — a broken chain means a row
-- was modified or deleted. Append-only at the DB level via RLS + no DELETE
-- grants to the app role.

CREATE TABLE audit_events (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL,
  project_id    UUID,
  actor_kind    VARCHAR(20)   NOT NULL DEFAULT 'SYSTEM'
                              CHECK (actor_kind IN ('USER','API_KEY','SYSTEM','SUPPORT')),
  actor_id      VARCHAR(60),
  actor_email   VARCHAR(320),
  actor_ip      INET,
  actor_ua      TEXT,
  action        VARCHAR(120)  NOT NULL,
  resource_type VARCHAR(60)   NOT NULL,
  resource_id   VARCHAR(255),
  outcome       VARCHAR(20)   NOT NULL DEFAULT 'SUCCESS'
                              CHECK (outcome IN ('SUCCESS','FAILURE','DENIED')),
  reason        TEXT,
  request_id    VARCHAR(60),
  diff_json     JSONB,
  metadata_json JSONB,
  prev_hash     VARCHAR(64),
  row_hash      VARCHAR(64)   NOT NULL,
  occurred_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);

-- Prevent UPDATE/DELETE at the row level (audit must be immutable).
-- The app role can only INSERT + SELECT.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY audit_insert_only ON audit_events FOR INSERT WITH CHECK (TRUE);
CREATE POLICY audit_select ON audit_events FOR SELECT USING (TRUE);

CREATE INDEX ON audit_events (tenant_id, occurred_at DESC);
CREATE INDEX ON audit_events (tenant_id, project_id, occurred_at DESC)
  WHERE project_id IS NOT NULL;
CREATE INDEX ON audit_events (tenant_id, action, occurred_at DESC);
CREATE INDEX ON audit_events (tenant_id, resource_type, resource_id, occurred_at DESC)
  WHERE resource_id IS NOT NULL;
