-- Voice call recordings + transcripts.
--
-- Two artefacts per recorded call:
--
--   • the audio file in S3 (encrypted at rest under the tenant DEK
--     via SSE-C; signed URLs only)
--   • the redacted transcript, stored inline so the dashboard +
--     conversation pane render without a follow-up download
--
-- Redaction is critical: PCI requires that card numbers spoken aloud
-- be muted in the audio AND scrubbed from the transcript. We store
-- both an `audio_redactions` array (timestamp ranges) and a
-- `transcript` field with substitutions like "[REDACTED-PAN]".

CREATE TABLE IF NOT EXISTS voice_recordings (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    -- The voice Message row this is the recording for.
    message_id      UUID NOT NULL,
    -- Audio object location.
    s3_bucket       TEXT NOT NULL,
    s3_key          TEXT NOT NULL,
    duration_ms     INT NOT NULL,
    sample_rate_hz  INT NOT NULL DEFAULT 16000,
    -- Did the customer consent? Required for PCI + a few jurisdictions.
    consent_captured BOOLEAN NOT NULL DEFAULT FALSE,
    consent_method  TEXT,                                   -- "DTMF", "VOICE_OPT_IN", "WRITTEN"
    -- Audio redaction ranges as ms offsets — the playback worker mutes
    -- these segments before serving.
    audio_redactions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    transcript_status TEXT NOT NULL DEFAULT 'PENDING'
                    CHECK (transcript_status IN ('PENDING','RUNNING','READY','FAILED')),
    transcript      TEXT,
    -- Whisper / Deepgram / etc.
    transcript_provider TEXT,
    -- Per-segment confidence + speaker turns. Null when transcript
    -- isn't ready yet.
    segments_json   JSONB,
    -- PII tokens we found + redacted in the transcript. Useful for the
    -- compliance vault: "we redacted 1 PAN and 2 SSNs from this call".
    redaction_summary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Retention. We auto-delete after the per-tenant retention window
    -- via a sweeper.
    expires_at      TIMESTAMPTZ NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS voice_recordings_message_idx
    ON voice_recordings (message_id);
CREATE INDEX IF NOT EXISTS voice_recordings_project_idx
    ON voice_recordings (project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_recordings_expiring_idx
    ON voice_recordings (expires_at);
