-- Auto-generated seed file for voice_ivr_trace

CREATE TABLE IF NOT EXISTS voice_ivr_trace (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL,
  node_id TEXT NOT NULL,
  node_type TEXT NOT NULL,
  input JSONB,
  output JSONB,
  entered_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON voice_ivr_trace (session_id, entered_at);
