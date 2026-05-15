-- Provider error code normalization.
--
-- Every SMS/voice/email provider returns a different error code for the
-- same logical failure: Twilio says `30005` for "destination unreachable",
-- Vonage says `25`, MessageBird says `7`, Sinch returns `4XX:RECIPIENT_NOT_FOUND`.
-- Without a normalization layer, every dispatcher (and downstream
-- analytics) has to know N×M codes.
--
-- This table maps every observed provider-specific code to a small
-- canonical taxonomy that the rest of the platform reasons over:
--
--   INVALID_DESTINATION         number/email doesn't exist or is malformed
--   UNDELIVERABLE_TEMPORARY     retry later (carrier congestion etc.)
--   UNDELIVERABLE_PERMANENT     give up (handset blocked, hard bounce)
--   BLOCKED_BY_CARRIER          provider rejected at carrier-policy layer
--   OPT_OUT                     recipient has opted out (STOP, unsubscribe)
--   RATE_LIMITED                provider says we're sending too fast
--   AUTH                        bad/expired credentials
--   PROVIDER_OUTAGE             provider returned 5xx
--   COMPLIANCE                  10DLC/DLT/WABA template not approved
--   UNKNOWN                     truly novel — operator triages
--
-- The dispatcher consults this on every failure to decide retry vs. DLQ
-- vs. permanent suppression vs. circuit-breaker. Operators add new
-- mappings via the admin UI when new codes show up in logs (the unknown
-- code log is queryable from the dashboard).

CREATE TABLE IF NOT EXISTS provider_error_codes (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider        TEXT NOT NULL,             -- 'twilio','vonage','sendgrid', ...
    channel         TEXT NOT NULL,             -- 'sms','voice','email','whatsapp', ...
    -- The vendor-specific code/string. We store as TEXT because some
    -- providers use strings and some integers; normalization at lookup.
    code            TEXT NOT NULL,
    -- The canonical category (see header comment).
    canonical_code  TEXT NOT NULL CHECK (canonical_code IN
        ('INVALID_DESTINATION','UNDELIVERABLE_TEMPORARY',
         'UNDELIVERABLE_PERMANENT','BLOCKED_BY_CARRIER','OPT_OUT',
         'RATE_LIMITED','AUTH','PROVIDER_OUTAGE','COMPLIANCE','UNKNOWN')),
    -- Whether the dispatcher should auto-retry this. Defaults follow
    -- canonical_code; override here for edge cases (e.g. one Twilio code
    -- normally counts as TEMPORARY but in practice never recovers).
    retryable       BOOLEAN NOT NULL,
    -- Suggested max retries (0 = don't retry, n = retry up to n times).
    max_retries     INTEGER NOT NULL DEFAULT 0,
    -- Human-readable description (vendor docs link, internal notes).
    description     TEXT,
    docs_url        TEXT,
    -- Tracks coverage: counter is bumped each time the dispatcher hits
    -- this code. Helps prioritize new mappings ("we've seen Twilio code
    -- 30113 12,000 times last month — please add it").
    observed_count  BIGINT NOT NULL DEFAULT 0,
    last_seen_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, channel, code)
);
CREATE INDEX IF NOT EXISTS provider_error_codes_canonical_idx
    ON provider_error_codes (canonical_code, channel);
CREATE INDEX IF NOT EXISTS provider_error_codes_observed_idx
    ON provider_error_codes (observed_count DESC, last_seen_at DESC);

-- Unknown-code buffer — dispatcher writes here when it encounters a code
-- not in the mapping table. Operators sweep this daily and either add a
-- mapping (which clears the row) or mark it ignored.
CREATE TABLE IF NOT EXISTS provider_error_codes_unknown (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    provider        TEXT NOT NULL,
    channel         TEXT NOT NULL,
    code            TEXT NOT NULL,
    -- Raw error message from the provider — useful for figuring out what
    -- the code means.
    sample_message  TEXT,
    -- Count + first/last seen.
    observed_count  BIGINT NOT NULL DEFAULT 1,
    first_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- 'PENDING' | 'IGNORED' (operator looked and decided not to map).
    status          TEXT NOT NULL DEFAULT 'PENDING'
        CHECK (status IN ('PENDING','IGNORED')),
    UNIQUE (provider, channel, code)
);
CREATE INDEX IF NOT EXISTS provider_error_codes_unknown_pending_idx
    ON provider_error_codes_unknown (status, observed_count DESC)
    WHERE status = 'PENDING';
