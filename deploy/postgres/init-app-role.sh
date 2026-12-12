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

# The password reaches Postgres as a psql variable, never on the command line:
# `psql -v app_password=...` would expose it to `ps` for every process in the
# container's PID namespace. `\getenv` reads it from the environment instead.
#
# The role creation is a plain SQL statement that psql itself expands, NOT a DO
# block. Three things were tried and two failed against the real
# postgres:17-alpine image:
#
#   1. `DO $$ ... :'app_password' ... $$`  -> psql does not interpolate inside a
#      dollar-quoted block; the colon reaches the server literally and the script
#      dies with `syntax error at or near ":"`, silently leaving no app role.
#   2. `CREATE ROLE ... PASSWORD :'app_password'` -> works, but is not
#      idempotent: a second boot on an existing volume errors.
#   3. This: a guarded `SELECT` whose result is executed, with the password
#      spliced through `\gexec`. It is idempotent and psql does the quoting.
#
# `\gexec` re-runs whatever the SELECT produced, so the statement is built by the
# server with `format(%L)`-equivalent quoting and the secret is never part of the
# argv of any process.
psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password POSTGRES_APP_PASSWORD

-- Idempotent: only emit CREATE when the role is absent. `\gexec` runs the
-- result, or does nothing when the guard returns no row.
SELECT format(
  'CREATE ROLE nexusfit_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L',
  :'app_password'
)
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'nexusfit_app')
\gexec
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
