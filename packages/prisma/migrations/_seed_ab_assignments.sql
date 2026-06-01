CREATE TABLE IF NOT EXISTS ab_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id UUID,
  project_id UUID,
  variant_id UUID REFERENCES ab_variants(id) ON DELETE CASCADE,
  assigned_at TIMESTAMPTZ DEFAULT now(),
  outcomes JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);
