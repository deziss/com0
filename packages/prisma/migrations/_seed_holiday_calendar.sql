-- Project holiday calendar.
--
-- Multiple subsystems need "is today a holiday for this project?":
--   • out-of-office (fires the holiday template instead of OOO)
--   • quiet-hours (extends to entire day)
--   • SLA module (excludes holidays from response-time SLOs)
--   • scheduled-reports (skips Monday digest if Monday is a holiday)
--
-- We centralize the calendar so all of them read from one place
-- instead of each maintaining their own list. Entries are project-
-- scoped because two projects in the same tenant may serve different
-- regional customer bases ("Acme US" follows US holidays, "Acme EU"
-- follows UK).
--
-- We pre-seed a global catalog of common public holidays per country
-- (`country_code`) that projects can opt into via `project_holiday_subscriptions`
-- rather than entering 50 rows manually.

CREATE TABLE IF NOT EXISTS holiday_calendar_entries (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id       UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name            TEXT NOT NULL,                   -- 'Christmas Day'
    observed_on     DATE NOT NULL,                   -- '2026-12-25'
    -- 'PUBLIC' (legally observed) | 'COMPANY' (we close on this day even
    -- though the country doesn't) | 'OBSERVED' (legal but shifted, e.g.
    -- when Christmas falls on a weekend).
    kind            TEXT NOT NULL DEFAULT 'PUBLIC'
        CHECK (kind IN ('PUBLIC','COMPANY','OBSERVED')),
    -- Tag that originated this row: 'CUSTOM' for hand-added, country
    -- code for ones imported from a country subscription.
    source          TEXT NOT NULL DEFAULT 'CUSTOM',
    -- Some teams want partial-day coverage (e.g. "half-day on Christmas
    -- Eve"). When set, OOO + SLA modules honor it.
    half_day        BOOLEAN NOT NULL DEFAULT FALSE,
    notes           TEXT,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_by      UUID,
    UNIQUE (project_id, observed_on, name)
);

CREATE INDEX IF NOT EXISTS holiday_calendar_lookup_idx
    ON holiday_calendar_entries (project_id, observed_on);

-- Country subscriptions: project opts into all PUBLIC holidays of a
-- country, kept in sync by the worker.
CREATE TABLE IF NOT EXISTS project_holiday_subscriptions (
    project_id      UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    country_code    TEXT NOT NULL,
    subscribed_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, country_code)
);

-- Global catalog of public holidays per country. Seeded from a static
-- source per year. Worker reads this + project_holiday_subscriptions to
-- materialize rows into holiday_calendar_entries with source = country_code.
CREATE TABLE IF NOT EXISTS public_holiday_catalog (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    country_code    TEXT NOT NULL,
    name            TEXT NOT NULL,
    observed_on     DATE NOT NULL,
    is_observed_shift BOOLEAN NOT NULL DEFAULT FALSE,
    UNIQUE (country_code, observed_on, name)
);

CREATE INDEX IF NOT EXISTS public_holiday_catalog_country_idx
    ON public_holiday_catalog (country_code, observed_on);
