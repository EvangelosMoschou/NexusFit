-- The gym floor plan: one gzipped, format-tagged payload per tenant.
--
-- WHY A NEW TABLE RATHER THAN A `site_config` ROW
--
-- The committed schema had no home for this, and `site_config` cannot provide
-- one: its `value` is JSONB, and a JSONB value cannot hold binary. The three
-- alternatives all fail for a *stored* reason, not a stylistic one:
--
--   1. `value JSONB` holding a base64 string. Works, but inflates the row by
--      ~33%, and every read pays a decode and every write pays an encode for
--      bytes that are already compressed and never queried. It also makes the
--      column's declared type lie: `site_config.value` is documented as
--      "configuration", and this is an opaque blob.
--   2. A `bytea` column added to `site_config`. Technically possible (a nullable
--      binary column used by exactly one key), but it breaks the table's
--      invariant that `value` is the row's payload, and it puts a 100 KB blob in
--      the table that `GET /api/config` reads on every visitor's page load —
--      exactly the coupling the SQLite module's comment says to avoid
--      (`src/lib/db/floorPlan.ts`: the plan "deliberately lives outside
--      `site_config`… that blob is downloaded by every visitor").
--   3. A dedicated table with a BYTEA column — what this file creates.
--
-- So: a dedicated table, because the payload is binary, is large, is written by
-- an admin save and is read only when someone opens the floor plan.
--
-- The payload is stored COMPRESSED and wrapped in the 3-byte envelope from the
-- data layer (`[0x4E, 0x46, 0x01]` = "NF", gzip). Keeping the compression in
-- the application rather than the column keeps the door open for a future codec
-- (the format byte is the version tag) without another migration, and keeps
-- Postgres from spending CPU on every write. `BYTEA` is the same storage class
-- as SQLite's `BLOB`, so the bytes move across unchanged.
--
-- One plan per tenant: `id` is the legacy SQLite row id (`'default'`), kept so
-- the row semantics — including "delete THE plan" — transfer unchanged. The
-- primary key is `(tenant_id, id)` rather than `id` alone because tenant ids are
-- no longer the database file.

BEGIN;

CREATE TABLE IF NOT EXISTS floor_plan (
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id              TEXT NOT NULL DEFAULT 'default',
  -- gzip stream prefixed with the 3-byte format envelope. Never NULL: "no plan"
  -- is the absence of a row, so a present row always holds readable bytes.
  payload         BYTEA NOT NULL,
  -- Envelope format name ('gzip'), so a future codec can be distinguished
  -- without inflating.
  payload_format  TEXT NOT NULL,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Isolation
-- ---------------------------------------------------------------------------
--
-- 002_rls.sql sweeps its own hardcoded table list, and it is already applied, so
-- it cannot be edited to include this table — a migration that has run must stay
-- the thing that ran. The policy is therefore declared here, in the same shape
-- and with the same FORCE semantics: without FORCE the table owner is exempt and
-- the boundary is decorative (see the note in 002_rls.sql).

ALTER TABLE floor_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE floor_plan FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation ON floor_plan;
CREATE POLICY tenant_isolation ON floor_plan
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

-- ---------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------
--
-- 003_roles.sql grants on `ALL TABLES IN SCHEMA public` and sets DEFAULT
-- PRIVILEGES, but DEFAULT PRIVILEGES only apply to objects created by the same
-- role that ran that ALTER. A migration Job that connects as a different role
-- than the one that ran 003 would therefore leave this table unreadable by the
-- application, with a "permission denied" that only shows up on the first plan
-- read. Granting explicitly makes the outcome independent of which role ran it;
-- GRANT is idempotent, so re-running is safe.

GRANT SELECT, INSERT, UPDATE, DELETE ON floor_plan TO nexusfit_app;

COMMIT;
