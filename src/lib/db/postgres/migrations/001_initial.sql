-- NexusFit — Postgres schema, version 1.
--
-- Translated from the SQLite DDL in `src/lib/db/schema.ts`. The shape is the
-- same; what changes is everything SQLite left implicit:
--
--   * every table carries `tenant_id`, because isolation is no longer "one file
--     per gym" but a row-level policy;
--   * ISO-8601 strings in TEXT become TIMESTAMPTZ, so range queries and date
--     arithmetic work without parsing in the app;
--   * JSON-in-TEXT becomes JSONB, so audit details and permissions are
--     queryable;
--   * BLOBs become BYTEA;
--   * the INTEGER-as-boolean columns become real BOOLEANs.
--
-- Ids stay TEXT: they are application-generated ("mem-8492", "floor-1") and
-- changing them would touch every row and every URL for no benefit.
--
-- Migrations are applied by ONE runner (a Kubernetes Job, or `npm run
-- db:migrate:` locally) and recorded in `schema_migrations`. The SQLite build
-- applied DDL idempotently on boot, which only works if exactly one process
-- boots at a time — an assumption orchestration removes.

BEGIN;

-- Applied versions, one row each. The runner inserts a row in the same
-- transaction as the DDL, so a failed migration leaves no trace.
CREATE TABLE IF NOT EXISTS schema_migrations (
  version     INTEGER PRIMARY KEY,
  name        TEXT NOT NULL,
  applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------

-- The registry that used to be `data/registry.db`. Each row is a gym.
CREATE TABLE IF NOT EXISTS tenants (
  id                     TEXT PRIMARY KEY,
  name                   TEXT NOT NULL,
  domains                JSONB NOT NULL DEFAULT '[]'::jsonb,
  admin_password_hash    TEXT NOT NULL,
  trainer_password_hash  TEXT NOT NULL DEFAULT '',
  access_key_hash        TEXT NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- `domains` used to be a JSON array in TEXT; a GIN index makes "which tenant
-- owns this Host" a real lookup instead of a scan.
CREATE INDEX IF NOT EXISTS tenants_domains_idx ON tenants USING GIN (domains);

-- ---------------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS members (
  id                   TEXT PRIMARY KEY,
  tenant_id            TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_code          TEXT NOT NULL,
  full_name            TEXT NOT NULL,
  email                TEXT NOT NULL,
  pin_code             TEXT NOT NULL,
  tier_name            TEXT NOT NULL DEFAULT 'Standard Gym Access',
  has_ai_access        BOOLEAN NOT NULL DEFAULT false,
  subscription_status  TEXT NOT NULL DEFAULT 'active',
  expires_at           DATE NOT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- `member_code` and `email` were globally UNIQUE in SQLite because each gym
  -- had its own file. They are unique PER GYM now: two gyms may legitimately
  -- both have an NX-1000 and a "maria@example.com".
  UNIQUE (tenant_id, member_code),
  UNIQUE (tenant_id, email)
);

CREATE INDEX IF NOT EXISTS members_tenant_idx ON members (tenant_id);
-- Login looks up by code or email within a tenant.
CREATE INDEX IF NOT EXISTS members_tenant_code_idx ON members (tenant_id, member_code);
CREATE INDEX IF NOT EXISTS members_tenant_email_idx ON members (tenant_id, lower(email));

CREATE TABLE IF NOT EXISTS workout_plans (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  plan_json   JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS workout_plans_member_idx ON workout_plans (tenant_id, member_id, created_at DESC);

-- Server-side member sessions: only the SHA-256 of the session id is stored.
CREATE TABLE IF NOT EXISTS member_sessions (
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  session_id_hash TEXT PRIMARY KEY,
  member_id     TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at    TIMESTAMPTZ NOT NULL,
  revoked_at    TIMESTAMPTZ,
  ip            TEXT,
  user_agent    TEXT
);

CREATE INDEX IF NOT EXISTS member_sessions_member_idx ON member_sessions (tenant_id, member_id);
-- The retention cron purges by expiry; a partial index keeps it cheap.
CREATE INDEX IF NOT EXISTS member_sessions_expiry_idx
  ON member_sessions (expires_at) WHERE revoked_at IS NULL;

-- Progressive-overload weight logs, synced server-side so they survive a new
-- device. Ordered newest first, deleted with the member.
CREATE TABLE IF NOT EXISTS exercise_logs (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id      TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  exercise_name  TEXT NOT NULL,
  weight_kg      NUMERIC(7, 2) NOT NULL,
  reps           INTEGER NOT NULL,
  logged_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS exercise_logs_member_idx ON exercise_logs (tenant_id, member_id, logged_at DESC);

-- ---------------------------------------------------------------------------
-- Visits and occupancy
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS visits (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id        TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  check_in_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  check_out_at     TIMESTAMPTZ,
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS visits_tenant_idx ON visits (tenant_id);
-- "Who is inside right now" is the hottest query in the app.
CREATE INDEX IF NOT EXISTS visits_open_idx ON visits (tenant_id, member_id) WHERE check_out_at IS NULL;
-- Occupancy analytics bucket by check-in time.
CREATE INDEX IF NOT EXISTS visits_checkin_idx ON visits (tenant_id, check_in_at);

-- Duplicate-entry and quick-re-entry anomalies.
CREATE TABLE IF NOT EXISTS access_events (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  event_type  TEXT NOT NULL,
  details     JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS access_events_tenant_idx ON access_events (tenant_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Staff and audit
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS staff_accounts (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  email          TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('admin', 'trainer')),
  password_hash  TEXT NOT NULL,
  permissions    JSONB NOT NULL DEFAULT '[]'::jsonb,
  active         BOOLEAN NOT NULL DEFAULT true,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at  TIMESTAMPTZ,
  UNIQUE (tenant_id, email)
);

CREATE INDEX IF NOT EXISTS staff_accounts_tenant_idx ON staff_accounts (tenant_id);

-- Server-side sessions for staff and legacy admin/trainer logins.
CREATE TABLE IF NOT EXISTS staff_sessions (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_key   TEXT NOT NULL,
  role        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ NOT NULL,
  revoked_at  TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS staff_sessions_tenant_idx ON staff_sessions (tenant_id, actor_key);

-- Append-only action history. Retained 12 months; actor identifiers are
-- anonymised when a staff account is deleted.
CREATE TABLE IF NOT EXISTS audit_log (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  actor_id     TEXT,
  actor_name   TEXT,
  actor_email  TEXT,
  actor_role   TEXT,
  actor_legacy BOOLEAN NOT NULL DEFAULT false,
  action       TEXT NOT NULL,
  entity_type  TEXT,
  entity_id    TEXT,
  details      JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip           TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_tenant_idx ON audit_log (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS audit_log_entity_idx ON audit_log (tenant_id, entity_type, entity_id);

-- ---------------------------------------------------------------------------
-- Content: notices, leads, media, config, floor plan
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS member_notifications (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  member_id   TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  type        TEXT NOT NULL,
  title       TEXT NOT NULL,
  body        TEXT NOT NULL,
  dedupe_key  TEXT,
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Generation is idempotent: the same dedupe key never creates a second row.
  UNIQUE (member_id, dedupe_key)
);

CREATE INDEX IF NOT EXISTS member_notifications_member_idx ON member_notifications (member_id, created_at DESC);

CREATE TABLE IF NOT EXISTS lead_inquiries (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  full_name       TEXT NOT NULL,
  email           TEXT NOT NULL,
  phone           TEXT,
  goal            TEXT,
  preferred_plan  TEXT,
  notes           TEXT,
  status          TEXT NOT NULL DEFAULT 'pending',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS lead_inquiries_tenant_idx ON lead_inquiries (tenant_id, created_at DESC);
CREATE INDEX IF NOT EXISTS lead_inquiries_email_idx ON lead_inquiries (tenant_id, lower(email));

-- Photos live in the database so a backup covers them. BYTEA, not a path.
CREATE TABLE IF NOT EXISTS media (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  mime_type   TEXT NOT NULL,
  data        BYTEA NOT NULL,
  published   BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS media_tenant_idx ON media (tenant_id, created_at DESC);

-- Key/value site configuration, including `gym_config` and the floor plan.
-- `value` was TEXT holding JSON; JSONB makes it queryable and validates it on
-- write instead of at read time.
CREATE TABLE IF NOT EXISTS site_config (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  key         TEXT NOT NULL,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

COMMIT;
