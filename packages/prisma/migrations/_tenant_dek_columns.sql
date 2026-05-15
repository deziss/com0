-- Adds the four envelope-encryption columns to the tenants table.
-- Idempotent — safe to re-run during dev resets.

ALTER TABLE tenants ADD COLUMN IF NOT EXISTS dek_cipher   BYTEA;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS dek_iv       BYTEA;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS dek_kid      TEXT;
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS dek_auth_tag BYTEA;

-- New tenants get a wrapped DEK lazily on first credential write.
-- Existing rows (if any) acquire one the first time SecretsService runs for
-- them — there's no SQL backfill because the wrapping requires the live KEK.
