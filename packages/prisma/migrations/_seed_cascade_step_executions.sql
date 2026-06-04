-- Auto-generated seed file for cascade_step_executions

CREATE TABLE IF NOT EXISTS cascade_step_executions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  execution_id UUID,
  step_id UUID,
  channel VARCHAR(50),
  message_id UUID,
  status VARCHAR(50),
  skip_reason VARCHAR(255),
  sent_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
