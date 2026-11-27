#!/usr/bin/env bash
#
# Postgres logical backup for hosts that run NexusFit WITHOUT Docker (PM2,
# systemd, bare metal). This is the cron alternative to the `db_backup` sidecar
# in docker-compose.yml, and it produces the same artefact: one
# `pg_dump --format=custom` archive per run.
#
# It replaces the old script, which tarred `data/*.db`. There is no data
# directory any more: NexusFit's entire state is in Postgres, so a backup is a
# DUMP, and a copy of `/var/lib/postgresql` taken while the server runs is a torn
# file tree that cannot be restored.
#
# USAGE
#   ./deploy/backup-db.sh [BACKUP_DIR]
#
#   BACKUP_DIR defaults to ./backups and is created with mode 0700.
#
# REQUIRED ENVIRONMENT (standard libpq variables, read by pg_dump itself)
#   PGHOST PGPORT PGDATABASE PGUSER PGPASSWORD
#   or a ~/.pgpass file with mode 0600, or peer/trust authentication.
#
# OPTIONAL
#   BACKUP_RETENTION_DAYS  delete archives older than this (default 14)
#   PG_DUMP_BIN            pg_dump binary (default: pg_dump on PATH)
#   BACKUP_PGUSER_HINT     only used in the error message
#
# THE ROLE MATTERS. This must run as the privileged owner/migration role, NOT as
# `nexusfit_app`. The app role is NOSUPERUSER and is therefore filtered by Row
# Level Security; pg_dump sets `row_security = off`, so the app role either
# errors or — depending on version and policies — writes an archive with rows
# missing. The check below refuses the app role outright.
#
# CRON EXAMPLE (03:15 daily, log kept, 14-day retention):
#   15 3 * * * PGHOST=127.0.0.1 PGDATABASE=nexusfit PGUSER=nexusfit_owner \
#     PGPASSWORD="$(cat /etc/nexusfit/pgpass)" \
#     /bin/bash /opt/nexusfit/deploy/backup-db.sh /var/backups/nexusfit \
#     >> /var/log/nexusfit-backup.log 2>&1
#
# Prefer PGPASSFILE over an inline PGPASSWORD in crontab: `ps` shows the
# environment of a running process to the same user, and crontab files are
# world-readable on some systems.

set -euo pipefail

# Backups contain member data and PIN hashes. Owner-only from the first byte:
# every file and directory this script creates inherits this.
umask 0077

BACKUP_DIR="${1:-./backups}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
PG_DUMP_BIN="${PG_DUMP_BIN:-pg_dump}"
PREFIX="nexusfit-"

log() { printf '[backup] %s\n' "$*"; }
die() {
  printf '[backup] ERROR: %s\n' "$*" >&2
  exit 1
}

# ---------------------------------------------------------------------------
# Preconditions. Checked BEFORE creating anything, so a misconfigured cron job
# fails loudly every day instead of quietly logging "done" with no archive.
# ---------------------------------------------------------------------------

[ -n "${PGHOST:-}" ] || die "PGHOST is not set"
[ -n "${PGDATABASE:-}" ] || die "PGDATABASE is not set"
[ -n "${PGUSER:-}" ] || die "PGUSER is not set"

if [ "$PGUSER" = "nexusfit_app" ]; then
  die "PGUSER is nexusfit_app, which is filtered by Row Level Security.
  pg_dump would fail or produce an INCOMPLETE archive. Use the privileged
  owner/migration role (POSTGRES_USER), never the application's DSN."
fi

command -v "$PG_DUMP_BIN" >/dev/null 2>&1 || die "$PG_DUMP_BIN not found on PATH.
  Install the postgresql-client package whose major version matches the server."

case "$RETENTION_DAYS" in
  '' | *[!0-9]*) die "BACKUP_RETENTION_DAYS must be a positive integer, got '$RETENTION_DAYS'" ;;
esac
[ "$RETENTION_DAYS" -gt 0 ] || die "BACKUP_RETENTION_DAYS must be greater than 0"

mkdir -p "$BACKUP_DIR"
chmod 0700 "$BACKUP_DIR"

# ---------------------------------------------------------------------------
# Dump
# ---------------------------------------------------------------------------

ts=$(date -u +%Y-%m-%dT%H-%M-%SZ)
final="$BACKUP_DIR/${PREFIX}${PGDATABASE}-${ts}.dump"
# Write to a `.part` name and rename only after the size check: a killed cron
# job must not leave a truncated file that a later "do we have a backup?" check
# counts as a backup.
part="$final.part"

cleanup() { rm -f "$part"; }
trap cleanup EXIT INT TERM

log "dumping $PGDATABASE from $PGHOST as $PGUSER"

# PGPASSWORD is inherited from the environment by libpq, so it never appears in
# argv (which `ps` shows to every local user) nor in this log.
if ! "$PG_DUMP_BIN" \
  --format=custom \
  --no-password \
  --no-owner \
  --no-privileges \
  --file "$part"; then
  die "pg_dump failed; nothing was written to $final"
fi

[ -s "$part" ] || die "pg_dump produced an empty archive"

chmod 0600 "$part"
mv -f "$part" "$final"
trap - EXIT INT TERM

bytes=$(wc -c <"$final" | tr -d ' ')
log "wrote $(basename "$final") ($bytes bytes)"

# ---------------------------------------------------------------------------
# Retention: only this script's own archives, matched by name, so a stray file
# an operator dropped in the directory is never deleted.
# ---------------------------------------------------------------------------

pruned=$(find "$BACKUP_DIR" -maxdepth 1 -type f \
  -name "${PREFIX}*.dump" -mtime "+${RETENTION_DAYS}" -print | wc -l | tr -d ' ')

if [ "$pruned" -gt 0 ]; then
  find "$BACKUP_DIR" -maxdepth 1 -type f \
    -name "${PREFIX}*.dump" -mtime "+${RETENTION_DAYS}" -print |
    while IFS= read -r old; do
      rm -f "$old"
      log "pruned $(basename "$old")"
    done
fi

log "done: 1 written, $pruned pruned, retention ${RETENTION_DAYS}d"
