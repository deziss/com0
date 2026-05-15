-- Backup verification drills.
--
-- The backup pipeline writes WAL-G archives + daily base backups to
-- S3, but a backup that's never been restored isn't a backup. We run
-- a scheduled "drill" worker that:
--
--   1. Spins up a throwaway Postgres pod
--   2. Restores the latest base + replays WAL to a target timestamp
--   3. Runs a battery of integrity SQL (counts, hash chains, FK refs)
--   4. Records the verdict + tears the pod down
--
-- The drill table is the audit trail. SOC 2 auditors love the row that
-- says "we restored the previous night's backup at 3am UTC and the
-- audit chain hash verified".

CREATE TABLE IF NOT EXISTS backup_drills (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    -- The backup we restored. WAL-G label or basebackup id.
    backup_label    TEXT NOT NULL,
    -- Timestamp we restored *to*. WAL is replayed up to this point so
    -- we can also verify PITR works.
    restore_target_at TIMESTAMPTZ NOT NULL,
    status          TEXT NOT NULL DEFAULT 'RUNNING'
                    CHECK (status IN ('RUNNING','PASSED','FAILED','ABANDONED')),
    -- Per-check results. We aggregate at the end into a single verdict.
    checks_json     JSONB,
    -- Bytes restored + wall-clock time, so a regression in restore
    -- speed shows up before it bites us during a real outage.
    bytes_restored  BIGINT,
    duration_ms     INT,
    error_message   TEXT,
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    finished_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS backup_drills_status_idx
    ON backup_drills (status, started_at DESC);
