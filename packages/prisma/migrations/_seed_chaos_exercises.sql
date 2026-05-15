-- Provider failover chaos exercises ("game days").
--
-- Once a quarter we deliberately yank a provider — set its breaker
-- open, refuse its credentials, throttle to 1 RPS — and see whether
-- the rest of the platform actually fails over cleanly. Without this
-- exercise, you only find out your fallback is broken at 3am during
-- a real outage.
--
-- Two row classes:
--
--   • chaos_exercises    — the parent: who scheduled it, what scope,
--                          start/end window, current state.
--   • chaos_observations — minute-bucketed metrics during the exercise
--                          (success rate, P95 latency, breaker state).
--                          Drives the post-exercise report.
--
-- The exercise model is deliberately conservative: only one active per
-- tenant, max 30-minute window, abort button immediately resets state.

CREATE TABLE IF NOT EXISTS chaos_exercises (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID REFERENCES projects(id) ON DELETE CASCADE,
    -- What we're injecting.
    fault_kind      TEXT NOT NULL
                    CHECK (fault_kind IN ('BREAKER_OPEN','AUTH_FAIL','LATENCY','RATE_LIMIT')),
    -- Targets — fault applies to these (channel, provider) pairs.
    target_channel  TEXT NOT NULL,
    target_provider TEXT NOT NULL,
    -- Behaviour params: latency adds N ms, rate_limit caps at N rps,
    -- auth_fail returns 401 N% of the time. Schema-light JSON so we
    -- can add fault kinds without a migration.
    fault_params    JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- Window.
    scheduled_start TIMESTAMPTZ NOT NULL,
    scheduled_end   TIMESTAMPTZ NOT NULL,
    actual_start    TIMESTAMPTZ,
    actual_end      TIMESTAMPTZ,
    status          TEXT NOT NULL DEFAULT 'SCHEDULED'
                    CHECK (status IN ('SCHEDULED','RUNNING','COMPLETED','ABORTED','FAILED')),
    abort_reason    TEXT,
    -- Verdict — hand-edited after the post-mortem.
    verdict         TEXT,
    runbook_link    TEXT,
    requested_by    UUID NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS chaos_exercises_active_idx
    ON chaos_exercises (status, scheduled_start)
    WHERE status IN ('SCHEDULED','RUNNING');
CREATE UNIQUE INDEX IF NOT EXISTS chaos_exercises_one_active_per_tenant_idx
    ON chaos_exercises (tenant_id)
    WHERE status IN ('SCHEDULED','RUNNING');

CREATE TABLE IF NOT EXISTS chaos_observations (
    exercise_id     UUID NOT NULL REFERENCES chaos_exercises(id) ON DELETE CASCADE,
    bucket_at       TIMESTAMPTZ NOT NULL,
    -- The fallback provider that picked up the slack.
    fallback_provider TEXT,
    success_rate    NUMERIC(5, 4) NOT NULL,
    p95_latency_ms  INT,
    failover_rate   NUMERIC(5, 4),       -- pct of sends that re-routed
    PRIMARY KEY (exercise_id, bucket_at)
);
