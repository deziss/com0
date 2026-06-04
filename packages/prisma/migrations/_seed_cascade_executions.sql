-- Auto-generated seed file for cascade_executions

CREATE TABLE IF NOT EXISTS cascade_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id UUID,
  rule_set_id UUID,
  contact_id UUID,
  trigger_event VARCHAR(255),
  payload_json JSONB,
  status VARCHAR(50) DEFAULT 'PENDING',
  stopped_reason VARCHAR(255),
  completed_at TIMESTAMPTZ,
  steps_sent INT DEFAULT 0,
  started_at TIMESTAMPTZ DEFAULT now(),
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
