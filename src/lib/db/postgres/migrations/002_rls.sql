-- Row Level Security: the tenant boundary, enforced by the database.
--
-- Under SQLite the boundary was the filesystem — each gym had its own
-- `nexusfit.db`, so a query physically could not reach another gym's data. Once
-- every gym shares one database that guarantee has to be re-established, and a
-- `WHERE tenant_id = $1` convention is not it: 72 hand-written methods, one
-- forgotten clause, one cross-tenant leak.
--
-- So the boundary lives here instead.
--
-- ## How the tenant is selected
--
-- The application opens a transaction and runs, before any other statement:
--
--     SET LOCAL app.tenant_id = '<tenant>';
--
-- `SET LOCAL` is scoped to the transaction, so a pooled connection cannot carry
-- one tenant's identity into the next request. The policies read it with
-- `current_setting('app.tenant_id', true)` — the `true` means "return NULL if
-- unset" instead of raising, and a NULL comparison yields NULL, which **fails
-- closed**: an unset tenant sees no rows rather than all of them.
--
-- ## The trap this file exists to avoid
--
-- RLS is bypassed by superusers AND, by default, by the table owner. Verified
-- against a real Postgres: with `ENABLE ROW LEVEL SECURITY` only, a superuser
-- connection still saw every tenant's rows. `FORCE ROW LEVEL SECURITY` closes
-- the owner case; the application must additionally connect as a role that is
-- NOT a superuser. Both are required — one without the other silently does
-- nothing.
--
-- `002_rls.sql` therefore does two things: forces RLS on every tenant table, and
-- (in `003_roles.sql`) the deployment connects as `nexusfit_app`, which is
-- `NOSUPERUSER`. The isolation test in `src/lib/db/postgres/rls.test.ts` is the
-- proof, not this comment: it connects as the app role, sets one tenant, and
-- asserts another tenant's row is invisible.

BEGIN;

-- One list, so a new table cannot be forgotten. `schema_migrations` and
-- `tenants` are deliberately absent: migrations run before any tenant context
-- exists, and the registry has to be readable to resolve a Host to a tenant.
DO $$
DECLARE
  t text;
  tenant_tables text[] := ARRAY[
    'members',
    'workout_plans',
    'member_sessions',
    'exercise_logs',
    'visits',
    'access_events',
    'staff_accounts',
    'staff_sessions',
    'audit_log',
    'member_notifications',
    'lead_inquiries',
    'media',
    'site_config'
  ];
BEGIN
  FOREACH t IN ARRAY tenant_tables LOOP
    -- FORCE is what makes the policy apply to the table owner as well as to
    -- ordinary roles. Without it this whole file is decorative.
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);

    -- Drop-then-create so this file is re-runnable.
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I
         USING (tenant_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))',
      t
    );
  END LOOP;
END
$$;

COMMIT;
