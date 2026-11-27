#!/usr/bin/env bash
# ==============================================================================
# NexusFit first-run setup and start (bare metal / VPS, no Docker).
#
# For Docker, use `docker compose ... up -d --build` instead — this script is the
# PM2/host path and expects Postgres to be reachable from here.
# ==============================================================================

set -e

# --- Postgres, not SQLite -----------------------------------------------------
# There is no data directory to create and no database file to prepare: the
# application connects to Postgres over the network and creates nothing. What it
# DOES need is a migrated schema, and it cannot apply migrations itself —
# the app role is NOSUPERUSER with no DDL permission, by design.
#
# So this script checks the two DSNs and runs the migrations, in that order,
# before the build. Migrating here (rather than at boot) is deliberate: several
# processes starting at once must not race on DDL.

if [ -z "${DATABASE_URL:-}" ]; then
  echo "ERROR: DATABASE_URL is not set." >&2
  echo "       Set it to the application DSN (role nexusfit_app), e.g." >&2
  echo "       postgres://nexusfit_app:PASSWORD@127.0.0.1:5432/nexusfit" >&2
  exit 1
fi

if [ -z "${MIGRATION_DATABASE_URL:-}" ]; then
  echo "ERROR: MIGRATION_DATABASE_URL is not set." >&2
  echo "       Migrations need a privileged role: nexusfit_app cannot run DDL." >&2
  echo "       e.g. postgres://nexusfit_owner:PASSWORD@127.0.0.1:5432/nexusfit" >&2
  exit 1
fi

case "$DATABASE_URL" in
  *"//nexusfit_app:"* | *"//nexusfit_app@"*) ;;
  *)
    echo "WARNING: DATABASE_URL does not look like the nexusfit_app role." >&2
    echo "         If it names a superuser, Row Level Security is bypassed and" >&2
    echo "         every gym can read every other gym's data. Verify with:" >&2
    echo "         select rolsuper from pg_roles where rolname = 'nexusfit_app';" >&2
    ;;
esac

echo "🚀 Starting NexusFit Production Setup..."

# 1. Install dependencies
echo "📦 Installing clean dependencies..."
npm ci --prefer-offline

# 2. Apply pending migrations BEFORE anything starts serving.
#    Idempotent: already-applied versions are skipped, so this is safe to re-run
#    on every deploy. Add --status to see what would run.
echo "🗄️  Applying Postgres migrations (privileged role)..."
DATABASE_URL="$MIGRATION_DATABASE_URL" npm run db:migrate

# 3. Build the Next.js production bundle
echo "⚙️ Building production bundle..."
npm run build

# 4. Start production server
echo "✅ Server ready! Starting on port 3000..."
npm run start
