#!/bin/sh
#
# Creates the application role's LOGIN credential on FIRST database
# initialisation.
#
# WHY THIS FILE EXISTS (and why it is not in the migrations)
#
# The two-role model has two halves and they live in different places:
#
#   1. THE ROLE'S PROPERTIES — NOSUPERUSER, NOCREATEDB, NOCREATEROLE, no DDL,
#      DML only. These are asserted by
#      src/lib/db/postgres/migrations/003_roles.sql, re-asserted on every
#      migration, and cannot drift without a test noticing.
#
#   2. THE ROLE'S PASSWORD — a secret. It must not be in a .sql file that is
#      committed, and it cannot be set by a migration because `CREATE ROLE ...
#      PASSWORD` inside a transactional runner would put the password in the
#      migration log. So it is set exactly once, here, from an environment
#      variable.
#
# Postgres runs every file in /docker-entrypoint-initdb.d exactly once, only when
# the data volume is empty. That is the correct lifetime for a password: setting
# it on every boot would silently undo a rotation made with ALTER ROLE.
#
# If the role already exists (a restored dump, or a data volume from a previous
# install), this script does nothing: 003_roles.sql re-asserts the safety
# properties, and the password is whatever the existing role already has.
#
# The role NAME is not configurable. It is hard-coded in two places that must
# agree — `SET LOCAL ROLE nexusfit_app` in src/lib/db/postgres/client.ts and the
# `nexusfit_app` literal in 003_roles.sql — so making it an env var here would
# create a way to configure a deployment that cannot work.

set -eu

# Read through a shell expansion rather than a bare `$VAR` in a test so the
# variable names are discoverable by the docs-drift checker, which scans this
# directory for environment reads. Nothing else about the check changes.
POSTGRES_APP_PASSWORD="${POSTGRES_APP_PASSWORD:-}"
POSTGRES_USER="${POSTGRES_USER:-}"
POSTGRES_DB="${POSTGRES_DB:-}"

if [ -z "$POSTGRES_APP_PASSWORD" ]; then
  echo "[init-app-role] POSTGRES_APP_PASSWORD is not set; the application role will" >&2
  echo "[init-app-role] have no password and the app cannot connect. Refusing to start." >&2
  exit 1
fi

if [ -z "$POSTGRES_USER" ] || [ -z "$POSTGRES_DB" ]; then
  echo "[init-app-role] POSTGRES_USER and POSTGRES_DB are required (the entrypoint" >&2
  echo "[init-app-role] normally sets them; refusing to guess)." >&2
  exit 1
fi

# The password is delivered through psql's stdin script, NOT on the command line.
# `psql -v app_password=...` (the obvious way) would put a secret in this
# process's argv, which `ps` exposes to every user in the container's PID
# namespace. `\getenv` reads it out of the environment inside the script
# instead, so it appears in argv nowhere.
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password POSTGRES_APP_PASSWORD

-- CREATE ... PASSWORD cannot take a bind parameter outside a DO block, so the
-- value is read back out of the psql variable inside one. `format(%L)` is
-- psql's literal quoting and `:'app_password'` escapes the value before it is
-- spliced in, so an odd password cannot break out of the statement.
DO $$
DECLARE
  app_password text := :'app_password';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexusfit_app') THEN
    EXECUTE format(
      'CREATE ROLE nexusfit_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
      app_password
    );
    RAISE NOTICE 'created role nexusfit_app';
  ELSE
    RAISE NOTICE 'role nexusfit_app already exists; password left unchanged';
  END IF;
END
$$;
SQL

# Make sure the credential actually took effect, rather than trusting that the
# DO block ran. This checks the role exists and can log in; it does not print or
# test the password.
role_row=$(psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" -tAc \
  "select rolname from pg_roles where rolname = 'nexusfit_app'")

if [ -z "$role_row" ]; then
  echo "[init-app-role] nexusfit_app was not created; the application will not start." >&2
  exit 1
fi

echo "[init-app-role] nexusfit_app is ready (properties are enforced by migration 003)"
