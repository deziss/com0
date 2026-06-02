-- Immutable audit event log with SHA-256 hash chain.
-- Support both snake_case and camelCase columns via sync triggers to satisfy
-- all service queries and inserts.
CREATE TABLE IF NOT EXISTS audit_events (
  id            UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     UUID          NOT NULL,
  "tenantId"    UUID,
  project_id    UUID,
  "projectId"   UUID,
  actor_kind    VARCHAR(20)   NOT NULL DEFAULT 'SYSTEM'
                              CHECK (actor_kind IN ('USER','API_KEY','SYSTEM','SUPPORT','AGENT','SUPPORT_IMPERSONATION')),
  "actorKind"   VARCHAR(20),
  actor_id      VARCHAR(60),
  "actorId"     VARCHAR(60),
  actor_email   VARCHAR(320),
  "actorEmail"  VARCHAR(320),
  actor_ip      INET,
  "actorIp"     INET,
  actor_ua      TEXT,
  "actorUa"     TEXT,
  action        VARCHAR(120)  NOT NULL,
  resource_type VARCHAR(60)   NOT NULL,
  "resourceType" VARCHAR(60),
  resource_id   VARCHAR(255),
  "resourceId"  VARCHAR(255),
  outcome       VARCHAR(20)   NOT NULL DEFAULT 'SUCCESS'
                              CHECK (outcome IN ('SUCCESS','FAILURE','DENIED')),
  reason        TEXT,
  request_id    VARCHAR(60),
  "requestId"   VARCHAR(60),
  diff_json     JSONB,
  "diffJson"    JSONB,
  metadata_json JSONB,
  "metadataJson" JSONB,
  prev_hash     VARCHAR(64),
  "prevHash"    VARCHAR(64),
  row_hash      VARCHAR(64)   NOT NULL,
  "rowHash"     VARCHAR(64),
  occurred_at   TIMESTAMPTZ   NOT NULL DEFAULT now(),
  "createdAt"   TIMESTAMPTZ
);

CREATE OR REPLACE FUNCTION sync_audit_events_columns()
RETURNS TRIGGER AS $$
BEGIN
  -- tenant_id
  IF NEW.tenant_id IS NOT NULL AND NEW."tenantId" IS NULL THEN
    NEW."tenantId" := NEW.tenant_id;
  ELSIF NEW."tenantId" IS NOT NULL AND NEW.tenant_id IS NULL THEN
    NEW.tenant_id := NEW."tenantId";
  END IF;

  -- project_id
  IF NEW.project_id IS NOT NULL AND NEW."projectId" IS NULL THEN
    NEW."projectId" := NEW.project_id;
  ELSIF NEW."projectId" IS NOT NULL AND NEW.project_id IS NULL THEN
    NEW.project_id := NEW."projectId";
  END IF;

  -- actor_kind
  IF NEW.actor_kind IS NOT NULL AND NEW."actorKind" IS NULL THEN
    NEW."actorKind" := NEW.actor_kind;
  ELSIF NEW."actorKind" IS NOT NULL AND NEW.actor_kind IS NULL THEN
    NEW.actor_kind := NEW."actorKind";
  END IF;

  -- actor_id
  IF NEW.actor_id IS NOT NULL AND NEW."actorId" IS NULL THEN
    NEW."actorId" := NEW.actor_id;
  ELSIF NEW."actorId" IS NOT NULL AND NEW.actor_id IS NULL THEN
    NEW.actor_id := NEW."actorId";
  END IF;

  -- actor_email
  IF NEW.actor_email IS NOT NULL AND NEW."actorEmail" IS NULL THEN
    NEW."actorEmail" := NEW.actor_email;
  ELSIF NEW."actorEmail" IS NOT NULL AND NEW.actor_email IS NULL THEN
    NEW.actor_email := NEW."actorEmail";
  END IF;

  -- actor_ip
  IF NEW.actor_ip IS NOT NULL AND NEW."actorIp" IS NULL THEN
    NEW."actorIp" := NEW.actor_ip;
  ELSIF NEW."actorIp" IS NOT NULL AND NEW.actor_ip IS NULL THEN
    NEW.actor_ip := NEW."actorIp";
  END IF;

  -- actor_ua
  IF NEW.actor_ua IS NOT NULL AND NEW."actorUa" IS NULL THEN
    NEW."actorUa" := NEW.actor_ua;
  ELSIF NEW."actorUa" IS NOT NULL AND NEW.actor_ua IS NULL THEN
    NEW.actor_ua := NEW."actorUa";
  END IF;

  -- resource_type
  IF NEW.resource_type IS NOT NULL AND NEW."resourceType" IS NULL THEN
    NEW."resourceType" := NEW.resource_type;
  ELSIF NEW."resourceType" IS NOT NULL AND NEW.resource_type IS NULL THEN
    NEW.resource_type := NEW."resourceType";
  END IF;

  -- resource_id
  IF NEW.resource_id IS NOT NULL AND NEW."resourceId" IS NULL THEN
    NEW."resourceId" := NEW.resource_id;
  ELSIF NEW."resourceId" IS NOT NULL AND NEW.resource_id IS NULL THEN
    NEW.resource_id := NEW."resourceId";
  END IF;

  -- request_id
  IF NEW.request_id IS NOT NULL AND NEW."requestId" IS NULL THEN
    NEW."requestId" := NEW.request_id;
  ELSIF NEW."requestId" IS NOT NULL AND NEW.request_id IS NULL THEN
    NEW.request_id := NEW."requestId";
  END IF;

  -- diff_json
  IF NEW.diff_json IS NOT NULL AND NEW."diffJson" IS NULL THEN
    NEW."diffJson" := NEW.diff_json;
  ELSIF NEW."diffJson" IS NOT NULL AND NEW.diff_json IS NULL THEN
    NEW.diff_json := NEW."diffJson";
  END IF;

  -- metadata_json
  IF NEW.metadata_json IS NOT NULL AND NEW."metadataJson" IS NULL THEN
    NEW."metadataJson" := NEW.metadata_json;
  ELSIF NEW."metadataJson" IS NOT NULL AND NEW.metadata_json IS NULL THEN
    NEW.metadata_json := NEW."metadataJson";
  END IF;

  -- prev_hash
  IF NEW.prev_hash IS NOT NULL AND NEW."prevHash" IS NULL THEN
    NEW."prevHash" := NEW.prev_hash;
  ELSIF NEW."prevHash" IS NOT NULL AND NEW.prev_hash IS NULL THEN
    NEW.prev_hash := NEW."prevHash";
  END IF;

  -- row_hash
  IF NEW.row_hash IS NOT NULL AND NEW."rowHash" IS NULL THEN
    NEW."rowHash" := NEW.row_hash;
  ELSIF NEW."rowHash" IS NOT NULL AND NEW.row_hash IS NULL THEN
    NEW.row_hash := NEW."rowHash";
  END IF;

  -- occurred_at / createdAt
  IF NEW.occurred_at IS NOT NULL AND NEW."createdAt" IS NULL THEN
    NEW."createdAt" := NEW.occurred_at;
  ELSIF NEW."createdAt" IS NOT NULL AND NEW.occurred_at IS NULL THEN
    NEW.occurred_at := NEW."createdAt";
  END IF;

  -- Keep in sync on updates
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id <> OLD.tenant_id THEN NEW."tenantId" := NEW.tenant_id; END IF;
    IF NEW."tenantId" <> OLD."tenantId" THEN NEW.tenant_id := NEW."tenantId"; END IF;
    IF NEW.project_id <> OLD.project_id THEN NEW."projectId" := NEW.project_id; END IF;
    IF NEW."projectId" <> OLD."projectId" THEN NEW.project_id := NEW."projectId"; END IF;
    IF NEW.occurred_at <> OLD.occurred_at THEN NEW."createdAt" := NEW.occurred_at; END IF;
    IF NEW."createdAt" <> OLD."createdAt" THEN NEW.occurred_at := NEW."createdAt"; END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sync_audit_events_columns ON audit_events;
CREATE TRIGGER trg_sync_audit_events_columns
BEFORE INSERT OR UPDATE ON audit_events
FOR EACH ROW EXECUTE FUNCTION sync_audit_events_columns();

-- Prevent UPDATE/DELETE at the row level (audit must be immutable).
-- The app role can only INSERT + SELECT.
ALTER TABLE audit_events ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS audit_insert_only ON audit_events;
CREATE POLICY audit_insert_only ON audit_events FOR INSERT WITH CHECK (TRUE);
DROP POLICY IF EXISTS audit_select ON audit_events;
CREATE POLICY audit_select ON audit_events FOR SELECT USING (TRUE);

CREATE INDEX IF NOT EXISTS audit_events_tenant_occurred_idx ON audit_events (tenant_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_tenant_project_occurred_idx ON audit_events (tenant_id, project_id, occurred_at DESC)
  WHERE project_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS audit_events_tenant_action_occurred_idx ON audit_events (tenant_id, action, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_tenant_resource_occurred_idx ON audit_events (tenant_id, resource_type, resource_id, occurred_at DESC)
  WHERE resource_id IS NOT NULL;
