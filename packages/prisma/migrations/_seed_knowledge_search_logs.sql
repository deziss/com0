-- Auto-generated seed file for knowledge_search_logs

CREATE TABLE IF NOT EXISTS knowledge_search_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id VARCHAR(255),
  project_id VARCHAR(255),
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);
