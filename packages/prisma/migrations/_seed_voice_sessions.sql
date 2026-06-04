-- Active and historical voice call sessions
CREATE TABLE IF NOT EXISTS voice_sessions (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id      UUID NOT NULL,
  tenant_id       UUID NOT NULL,
  call_sid        TEXT NOT NULL,           -- provider call SID
  direction       TEXT NOT NULL,           -- INBOUND | OUTBOUND
  provider        TEXT NOT NULL,           -- TWILIO | VONAGE | TELNYX | PLIVO
  from_number     TEXT NOT NULL,
  to_number       TEXT NOT NULL,
  sender_id       UUID,                    -- FK to sender_identities
  ivr_flow_id     UUID,                    -- active IVR flow assignment
  status          TEXT NOT NULL DEFAULT 'INITIATED',
  answered_at     TIMESTAMPTZ,
  ended_at        TIMESTAMPTZ,
  duration_sec    INTEGER,
  hangup_cause    TEXT,
  recording_sid   TEXT,
  recording_url   TEXT,
  recording_status TEXT,                   -- NONE | PENDING | COMPLETED | FAILED
  transcription_status TEXT DEFAULT 'NONE',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT vs_direction_ck CHECK (direction IN ('INBOUND','OUTBOUND')),
  CONSTRAINT vs_status_ck    CHECK (status IN (
    'INITIATED','RINGING','IN_PROGRESS','ON_HOLD','COMPLETED','FAILED','BUSY','NO_ANSWER','CANCELLED'))
);
CREATE UNIQUE INDEX IF NOT EXISTS voice_sessions_call_sid_ux ON voice_sessions(call_sid);
CREATE INDEX IF NOT EXISTS voice_sessions_project_idx  ON voice_sessions(project_id, created_at);
CREATE INDEX IF NOT EXISTS voice_sessions_status_idx   ON voice_sessions(status) WHERE status IN ('INITIATED','RINGING','IN_PROGRESS','ON_HOLD');

-- Call legs (multi-party / conference / transfer)
CREATE TABLE IF NOT EXISTS voice_call_legs (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id    UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  leg_sid       TEXT NOT NULL,
  leg_type      TEXT NOT NULL DEFAULT 'PARTICIPANT',  -- PARTICIPANT | TRANSFER | CONFERENCE_BRIDGE
  participant   TEXT NOT NULL,               -- phone number or agent ID
  joined_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  left_at       TIMESTAMPTZ,
  duration_sec  INTEGER,
  muted         BOOLEAN NOT NULL DEFAULT false,
  on_hold       BOOLEAN NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS voice_legs_session_idx ON voice_call_legs(session_id);

-- DTMF input log (for IVR analytics)
CREATE TABLE IF NOT EXISTS voice_dtmf_inputs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  flow_node   TEXT,            -- IVR node that gathered the input
  digits      TEXT NOT NULL,
  gathered_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS voice_dtmf_session_idx ON voice_dtmf_inputs(session_id);

-- Per-call quality metrics (MOS, jitter, packet loss)
CREATE TABLE IF NOT EXISTS voice_quality_metrics (
  session_id    UUID PRIMARY KEY REFERENCES voice_sessions(id) ON DELETE CASCADE,
  mos_score     NUMERIC(4,2),
  jitter_ms     NUMERIC(8,2),
  packet_loss_pct NUMERIC(5,2),
  rtt_ms        NUMERIC(8,2),
  codec         TEXT,
  reported_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- IVR node execution trace (full audit trail per session)
CREATE TABLE IF NOT EXISTS voice_ivr_trace (
  id          UUID DEFAULT gen_random_uuid(),
  session_id  UUID NOT NULL REFERENCES voice_sessions(id) ON DELETE CASCADE,
  node_id     TEXT NOT NULL,
  node_type   TEXT NOT NULL,    -- play | gather | record | transfer | say | recognize | agent | webhook
  input       JSONB NOT NULL DEFAULT '{}',
  output      JSONB NOT NULL DEFAULT '{}',
  entered_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  exited_at   TIMESTAMPTZ,
  PRIMARY KEY (id, entered_at)
) PARTITION BY RANGE (entered_at);
CREATE TABLE IF NOT EXISTS voice_ivr_trace_default PARTITION OF voice_ivr_trace DEFAULT;
CREATE INDEX IF NOT EXISTS voice_ivr_trace_session_idx ON voice_ivr_trace(session_id, entered_at);
