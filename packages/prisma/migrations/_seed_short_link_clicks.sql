-- Auto-generated seed file for short_link_clicks

CREATE TABLE IF NOT EXISTS short_link_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id UUID NOT NULL,
  contact_id UUID,
  country_code TEXT,
  region_code TEXT,
  ip_prefix TEXT,
  client_type TEXT NOT NULL DEFAULT 'UNKNOWN',
  is_unique BOOLEAN NOT NULL DEFAULT false,
  clicked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ON short_link_clicks (link_id, ip_prefix, clicked_at DESC);
