-- Per-contact consent timeline.
--
-- The Contact row holds the *current* consent flags (consentEmail,
-- consentSms, etc). For GDPR + CCPA + CASL, that's not enough — we
-- need to prove *when* and *how* the recipient gave or withdrew
-- consent. This table is the immutable history.
--
-- Every flip of a consent flag (via the preference center, an STOP
-- reply, a CSAT-driven opt-out, a manual operator change) writes a
-- row here. The Contact row's flags are derived from the latest row
-- per (contact, channel).
--
-- "Source" tells the regulator whether consent was obtained
-- legitimately:
--
--   • CHECKBOX        — operator enabled an unchecked-by-default opt-in
--   • DOUBLE_OPT_IN   — recipient confirmed via email/SMS link
--   • PREFERENCE      — preference center toggle
--   • OPERATOR        — manual change via dashboard
--   • SUPPRESSION     — automatic (STOP reply, hard bounce, complaint)
--   • DSR             — data subject request (RESTRICT/OBJECT verb)
--   • IMPORT          — CSV upload (operator must vouch the list is consented)

CREATE TABLE IF NOT EXISTS consent_events (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    channel         TEXT NOT NULL CHECK (channel IN ('EMAIL','SMS','WHATSAPP','PUSH','VOICE')),
    -- TRUE = consent granted; FALSE = withdrawn.
    granted         BOOLEAN NOT NULL,
    source          TEXT NOT NULL
                    CHECK (source IN ('CHECKBOX','DOUBLE_OPT_IN','PREFERENCE','OPERATOR','SUPPRESSION','DSR','IMPORT')),
    -- Free-form proof: IP address + user agent for opt-ins, message
    -- id for STOP replies, operator id + reason for manual changes.
    evidence_json   JSONB,
    -- Backref to a request — preference-center token, suppression
    -- entry id, DSR request id, etc. Regulators love the breadcrumb.
    correlated_with TEXT,
    occurred_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Hash-chained: same pattern as audit_events. A consent log that
    -- can be silently edited isn't worth the storage.
    prev_hash       TEXT,
    row_hash        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS consent_events_contact_idx
    ON consent_events (contact_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS consent_events_tenant_recent_idx
    ON consent_events (tenant_id, occurred_at DESC);
