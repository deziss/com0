-- Team management: tenant members, roles, skill groups, and working hours.
-- The TenantMember row is the join between a User and a Tenant; Role
-- controls what the member can do (RBAC). Teams are named groups of
-- agents for conversation routing.

CREATE TABLE users (
  id              UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  email           VARCHAR(320)  UNIQUE NOT NULL,
  email_verified  BOOLEAN       NOT NULL DEFAULT FALSE,
  full_name       VARCHAR(200),
  avatar_url      TEXT,
  locale          VARCHAR(10),
  timezone        VARCHAR(60),
  last_login_at   TIMESTAMPTZ,
  created_at      TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE INDEX ON users (lower(email));

-- ------------------------------------------------------------------ --

CREATE TABLE tenant_members (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  user_id     UUID        NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role        VARCHAR(20) NOT NULL
              CHECK (role IN
                ('SUPERADMIN','ADMIN','DEVELOPER','OPERATOR','VIEWER','BILLING')),
  accepted_at TIMESTAMPTZ,               -- NULL = pending invite
  last_active_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, user_id)
);

CREATE INDEX ON tenant_members (tenant_id, role);
CREATE INDEX ON tenant_members (user_id);
-- Pending invite sweep
CREATE INDEX ON tenant_members (tenant_id) WHERE accepted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE agent_teams (
  id          UUID          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID          NOT NULL,
  project_id  UUID          NOT NULL,
  name        VARCHAR(80)   NOT NULL,
  description VARCHAR(280),
  timezone    VARCHAR(60),
  is_default  BOOLEAN       NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  deleted_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX agent_teams_default_unique
  ON agent_teams (tenant_id, project_id)
  WHERE is_default AND deleted_at IS NULL;

CREATE INDEX ON agent_teams (tenant_id, project_id) WHERE deleted_at IS NULL;

-- ------------------------------------------------------------------ --

CREATE TABLE agent_team_members (
  team_id    UUID        NOT NULL REFERENCES agent_teams(id) ON DELETE CASCADE,
  user_id    UUID        NOT NULL REFERENCES users(id)        ON DELETE RESTRICT,
  role       VARCHAR(20) NOT NULL DEFAULT 'MEMBER'
             CHECK (role IN ('LEAD','MEMBER')),
  joined_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, user_id)
);

CREATE INDEX ON agent_team_members (user_id);

-- ------------------------------------------------------------------ --
-- Custom role permissions (future RBAC expansion beyond fixed roles).

CREATE TABLE custom_role_permissions (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   UUID        NOT NULL,
  role_name   VARCHAR(40) NOT NULL,
  resource    VARCHAR(60) NOT NULL,
  action      VARCHAR(20) NOT NULL
              CHECK (action IN ('create','read','update','delete','execute')),
  is_granted  BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, role_name, resource, action)
);

CREATE INDEX ON custom_role_permissions (tenant_id, role_name);
