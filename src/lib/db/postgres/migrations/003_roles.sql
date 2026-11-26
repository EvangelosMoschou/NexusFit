-- The role the application connects as.
--
-- This is half of the RLS guarantee. `002_rls.sql` forces policies on; this
-- makes them *apply*. A superuser bypasses RLS unconditionally, and the default
-- `postgres` superuser is exactly what a naive deployment would connect as — at
-- which point every policy is silently ignored, which was verified against a
-- real Postgres before this file was written.
--
-- `NOSUPERUSER` is the load-bearing attribute. `LOGIN` and the password are
-- provisioned by the deployment (Helm sets them from a Secret); this file only
-- asserts the properties that must never drift.
--
-- Consequence worth stating: the app role cannot run DDL. Migrations therefore
-- run as a separate, privileged role in their own one-shot Job, and the
-- long-running application never holds permission to alter its own schema.

BEGIN;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexusfit_app') THEN
    CREATE ROLE nexusfit_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
  END IF;
END
$$;

-- Re-assert on every migration rather than only at creation: a role that gained
-- SUPERUSER by accident must be caught, not trusted.
ALTER ROLE nexusfit_app NOSUPERUSER NOCREATEDB NOCREATEROLE;

GRANT USAGE ON SCHEMA public TO nexusfit_app;

-- DML only. No TRUNCATE (it would bypass row visibility via a different path),
-- no DDL, no ownership.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO nexusfit_app;
-- Identity columns on audit_log and access_events.
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO nexusfit_app;

-- Tables created by a later migration must be reachable without re-granting by
-- hand each time.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO nexusfit_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO nexusfit_app;

-- `tenants` is resolved by Host BEFORE a tenant is known, so it cannot be behind
-- the tenant policy. Read-only for the app; writes go through the provisioning
-- CLI, which connects as the migration role.
GRANT SELECT ON tenants TO nexusfit_app;

COMMIT;
