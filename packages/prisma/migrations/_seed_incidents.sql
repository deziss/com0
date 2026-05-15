-- Public status page incidents.
--
-- Two tables:
--
--   • status_incidents       — one row per incident; status moves
--                              INVESTIGATING → IDENTIFIED → MONITORING → RESOLVED.
--   • status_incident_updates — append-only operator updates within an
--                              incident; each update can change the status.
--
-- The status page renders the union of "currently open incidents" + a
-- 90-day history. Subscribers (status_subscribers) get an email per
-- incident.create + each subsequent update.

CREATE TABLE IF NOT EXISTS status_incidents (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title           TEXT NOT NULL,
    summary         TEXT,
    severity        TEXT NOT NULL DEFAULT 'MINOR'
                    CHECK (severity IN ('MINOR', 'MAJOR', 'CRITICAL', 'MAINTENANCE')),
    status          TEXT NOT NULL DEFAULT 'INVESTIGATING'
                    CHECK (status IN ('INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'POSTMORTEM')),
    affected_components TEXT[] NOT NULL DEFAULT '{}',
    started_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at     TIMESTAMPTZ,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_incidents_started_idx
    ON status_incidents (started_at DESC);
CREATE INDEX IF NOT EXISTS status_incidents_open_idx
    ON status_incidents (started_at DESC)
    WHERE status != 'RESOLVED';

CREATE TABLE IF NOT EXISTS status_incident_updates (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    incident_id     UUID NOT NULL REFERENCES status_incidents(id) ON DELETE CASCADE,
    status          TEXT NOT NULL
                    CHECK (status IN ('INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'POSTMORTEM')),
    body            TEXT NOT NULL,
    created_by      UUID,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_incident_updates_incident_idx
    ON status_incident_updates (incident_id, created_at);

-- Email subscribers — each row is "send this address an email when a
-- new incident starts or an existing one updates". `verified_at` is
-- set after the user clicks the double-opt-in link, so we never email
-- someone who didn't actually request it.
CREATE TABLE IF NOT EXISTS status_subscribers (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email           CITEXT NOT NULL UNIQUE,
    confirmation_token TEXT NOT NULL,
    verified_at     TIMESTAMPTZ,
    unsubscribed_at TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS status_subscribers_active_idx
    ON status_subscribers (verified_at)
    WHERE verified_at IS NOT NULL AND unsubscribed_at IS NULL;
