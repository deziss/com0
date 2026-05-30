-- Voice transcription pipeline.
--
-- `voice-recording` stores call recordings; this module owns the
-- transcripts that come out of running them through speech-to-text.
-- Common reasons to transcribe:
--   • Searchable call history ("find the call where the rep promised
--     a refund").
--   • Quality monitoring (sample N transcripts/day for QA).
--   • Compliance keyword detection ("did we say the legally-required
--     disclaimer?").
--   • Sentiment analysis input.
--
-- Each transcription job is bound to a voice_recording_id + a provider
-- (deepgram, assemblyai, whisper, openai-realtime). Results include
-- per-word timing for the dashboard player to highlight as it scrubs.

CREATE TABLE IF NOT EXISTS voice_transcription_jobs (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    recording_id    UUID NOT NULL,
    -- 'DEEPGRAM','ASSEMBLY_AI','WHISPER','OPENAI_REALTIME','AZURE_STT'.
    provider        TEXT NOT NULL,
    -- Auto-detect when null; otherwise BCP-47 ('en-US','es-MX',...).
    language        TEXT,
    -- Two-speaker diarization (caller + agent) is common; multi-party
    -- conference calls request more.
    diarize         BOOLEAN NOT NULL DEFAULT TRUE,
    -- Optional vocabulary boosting — proper nouns + product names.
    keywords        TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    -- 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED'.
    state           TEXT NOT NULL DEFAULT 'QUEUED'
        CHECK (state IN ('QUEUED','RUNNING','COMPLETED','FAILED')),
    -- Per-job billing snapshot.
    cost_cents      INTEGER NOT NULL DEFAULT 0,
    -- Full text — what the player + search uses.
    full_text       TEXT,
    -- Confidence score for the entire transcript (0..1). Sub-0.5 calls
    -- get re-queued with a more accurate (slower, costlier) provider.
    confidence      DOUBLE PRECISION,
    -- Sentiment derived from the transcript (-1..+1). NULL until
    -- analyzed. The inbound-classifier service post-processes here.
    sentiment       DOUBLE PRECISION,
    error_message   TEXT,
    duration_ms     INTEGER,
    triggered_by    UUID,
    started_at      TIMESTAMPTZ,
    completed_at    TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (recording_id, provider)
);

CREATE INDEX IF NOT EXISTS voice_transcription_jobs_due_idx
    ON voice_transcription_jobs (state, created_at) WHERE state = 'QUEUED';
CREATE INDEX IF NOT EXISTS voice_transcription_jobs_recording_idx
    ON voice_transcription_jobs (recording_id, created_at DESC);
CREATE INDEX IF NOT EXISTS voice_transcription_jobs_search_idx
    ON voice_transcription_jobs USING GIN (to_tsvector('english', COALESCE(full_text, '')));

-- Per-word segments with timing and speaker label.
CREATE TABLE IF NOT EXISTS voice_transcription_segments (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id          UUID NOT NULL REFERENCES voice_transcription_jobs(id) ON DELETE CASCADE,
    speaker         TEXT,             -- 'caller', 'agent', or numeric label for multi-party
    start_ms        INTEGER NOT NULL,
    end_ms          INTEGER NOT NULL,
    text            TEXT NOT NULL,
    confidence      DOUBLE PRECISION,
    -- Optional intent / entity annotations from a downstream NLU pass.
    annotations     JSONB
);

CREATE INDEX IF NOT EXISTS voice_transcription_segments_job_idx
    ON voice_transcription_segments (job_id, start_ms);
