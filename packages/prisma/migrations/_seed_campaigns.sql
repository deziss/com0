-- Multi-channel campaigns.
--
-- A campaign is a batch send to a saved segment (or ad-hoc audience) with
-- scheduling, budget cap, A/B experiment integration, channel cascade, and
-- per-run stats. It sits above the raw messaging layer: the campaign engine
-- generates individual message queue entries; the existing dispatchers
-- deliver them.
--
-- Cascade: if party has no WhatsApp consent, fall back to SMS; if no SMS
-- opt-in, fall back to email. The ordered `cascade_channels` array encodes
-- this preference list.

CREATE TABLE IF NOT EXISTS campaigns (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL,
    project_id      UUID NOT NULL,
    name            TEXT NOT NULL,
    description     TEXT,
    -- 'EMAIL' | 'SMS' | 'WHATSAPP' | 'PUSH' | 'IN_APP' | 'RCS' | 'CASCADE'
    channel         TEXT NOT NULL,
    -- For CASCADE campaigns: ordered preferred channels.
    cascade_channels TEXT[] NOT NULL DEFAULT '{}',
    -- Target audience.
    segment_id      UUID,
    -- For ad-hoc audience: raw JSON filter (same shape as segment builder).
    audience_filter JSONB,
    -- Template per channel (for CASCADE, one template_id per channel in JSON).
    template_id     UUID,
    -- A/B experiment linked to this campaign.
    experiment_id   UUID,
    -- Scheduling.
    -- 'DRAFT' | 'SCHEDULED' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'CANCELLED' | 'FAILED'
    status          TEXT NOT NULL DEFAULT 'DRAFT'
        CHECK (status IN
            ('DRAFT','SCHEDULED','RUNNING','PAUSED','COMPLETED','CANCELLED','FAILED')),
    scheduled_at    TIMESTAMPTZ,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    -- Budget cap: hard stop once spend_cents reaches this. NULL = unlimited.
    budget_cents    BIGINT,
    spend_cents     BIGINT NOT NULL DEFAULT 0,
    -- Sending rate limit: messages per minute (NULL = unlimited).
    rate_per_minute INTEGER,
    -- Timezone for scheduled_at display + quiet-hours enforcement.
    timezone        TEXT NOT NULL DEFAULT 'UTC',
    -- Stats (denormalised counters updated by the analytics worker).
    total_recipients    BIGINT NOT NULL DEFAULT 0,
    messages_queued     BIGINT NOT NULL DEFAULT 0,
    messages_sent       BIGINT NOT NULL DEFAULT 0,
    messages_delivered  BIGINT NOT NULL DEFAULT 0,
    messages_failed     BIGINT NOT NULL DEFAULT 0,
    opens               BIGINT NOT NULL DEFAULT 0,
    clicks              BIGINT NOT NULL DEFAULT 0,
    unsubscribes        BIGINT NOT NULL DEFAULT 0,
    conversions         BIGINT NOT NULL DEFAULT 0,
    -- Who created / last modified.
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS campaigns_tenant_status_idx
    ON campaigns (tenant_id, project_id, status, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS campaigns_scheduled_idx
    ON campaigns (scheduled_at)
    WHERE status = 'SCHEDULED' AND scheduled_at IS NOT NULL;

-- Per-recipient send row — one row per (campaign, contact).
-- Written by the campaign expansion worker; read by the dispatcher.
CREATE TABLE IF NOT EXISTS campaign_messages (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id     UUID NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    contact_id      UUID NOT NULL,
    -- Which channel was actually used (after cascade resolution).
    channel         TEXT NOT NULL,
    -- The underlying message_id once dispatched.
    message_id      UUID,
    -- 'QUEUED' | 'SENT' | 'DELIVERED' | 'FAILED' | 'SKIPPED'
    status          TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (status IN ('QUEUED','SENT','DELIVERED','FAILED','SKIPPED')),
    -- SKIPPED reason: 'NO_CONSENT' | 'DNC_BLOCKED' | 'SUPPRESSED' | 'BUDGET_EXCEEDED'
    skip_reason     TEXT,
    queued_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    sent_at         TIMESTAMPTZ,
    PRIMARY KEY (id)  -- already set above; belt+suspenders for partitioning
);
CREATE INDEX IF NOT EXISTS campaign_messages_campaign_status_idx
    ON campaign_messages (campaign_id, status);
CREATE INDEX IF NOT EXISTS campaign_messages_contact_idx
    ON campaign_messages (contact_id, campaign_id);
CREATE INDEX IF NOT EXISTS campaign_messages_queued_idx
    ON campaign_messages (queued_at ASC) WHERE status = 'QUEUED';
