# Hetzner deployment checklist

A single Hetzner VPS (CX22 or larger is enough for a single gym) running Docker
Compose: Postgres 17, the Next.js app, Caddy for TLS, a `pg_dump` backup sidecar
and the GDPR retention job.

## 0. The two database roles, before anything else

The stack runs **one Postgres database with two roles**, and using the wrong one
is a silent security failure rather than an error:

| Role | Password comes from | What it may do | Who uses it |
|---|---|---|---|
| `nexusfit_owner` (= `POSTGRES_USER`) | `POSTGRES_PASSWORD` | Superuser: DDL, `BYPASSRLS` **by construction** | the one-shot `migrate` service, the provisioning CLIs, `pg_dump` |
| `nexusfit_app` | `POSTGRES_APP_PASSWORD` | `NOSUPERUSER`, DML only, no DDL | the application, and nothing else |

Postgres skips every Row Level Security policy for a superuser. RLS is the only
thing separating one gym's members from another gym's inside a shared database,
so an app connected as `nexusfit_owner` would serve every tenant everything,
with no error to notice. The DSNs are therefore two different variables:

- `DATABASE_URL` — **the app's**, must be `nexusfit_app`.
- `MIGRATION_DATABASE_URL` — **privileged**, used only by the `migrate` service.

## 1. Prerequisites

- A server with Docker Engine and the Compose plugin.
- DNS: an `A` (and optionally `AAAA`) record for the domain pointing at the
  server's public IP.
- Firewall: allow SSH, 80 and 443 only. Do **not** expose port 3000 or 5432.
  Compose binds the app to `127.0.0.1` and publishes no Postgres port at all.
- Disk: Postgres holds every member record, plan, media blob and audit row. Give
  `/var/lib/docker` room for the data volume **plus at least 3× the database size**
  for dumps and their rotation.

## 2. Configure

```bash
git clone <repo> nexusfit && cd nexusfit
cp deploy/.env.production.example deploy/.env
chmod 600 deploy/.env
# edit deploy/.env: SITE_DOMAIN, NEXT_PUBLIC_SITE_URL,
# POSTGRES_DB, POSTGRES_USER, POSTGRES_PASSWORD, POSTGRES_APP_PASSWORD,
# DATABASE_URL, MIGRATION_DATABASE_URL,
# SESSION_SECRET, ADMIN_PASSWORD, TRAINER_PASSWORD, ACCESS_CONTROL_KEY,
# GYM_TIMEZONE, CRON_SECRET (and GEMINI_API_KEY if used)
```

Generate the secrets with `openssl rand -hex 32` (secrets) / `-hex 24`
(database passwords). If a database password contains any of `@ : / ? # [ ] %`,
percent-encode it inside the two DSNs or pick an alphanumeric one.

`SESSION_SECRET` must be at least 16 characters. Compose refuses to start if the
required values — including both DSNs and all three `POSTGRES_*` passwords — are
missing, which is deliberate.

## 3. Build and start

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

Startup order is enforced by dependencies, not by luck:

```
postgres  (waits for pg_isready)
   ├── migrate  (runs to completion, must exit 0)
   │      ├── nexusfit_app  (starts, becomes healthy)
   │      │      ├── caddy           (starts once the app is healthy)
   │      │      └── retention_cron   (same)
   │      └── db_backup    (only dumps a migrated database)
```

Check it:

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml ps
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs migrate
curl -fsS https://<domain>/api/health
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f nexusfit_app
```

`nexusfit_migrate` is supposed to show `Exited (0)`. If it shows anything else,
read its logs: the app will not have started, and that is correct — a
half-migrated database is worse than a site that is down.

Dry-run what the migrations would do, any time, without touching the app:

```bash
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm migrate node deploy/migrate.mjs --status
```

`deploy/migrate.mjs` is a thin wrapper around `scripts/migrate.mjs`. It exists
because the two DSNs are easy to swap: it refuses a DSN naming `nexusfit_app`
(no DDL), refuses `postgres` unless `ALLOW_MIGRATE_AS_SUPERUSER=1`, and
cross-checks the DSN's role/database/password against `POSTGRES_USER`,
`POSTGRES_DB` and `POSTGRES_PASSWORD` so a half-edited `deploy/.env` is a clear
error instead of a migration applied to the wrong database.

The admin panel is at `https://<domain>/admin` with `ADMIN_PASSWORD` (owner /
recovery) or with a named staff admin account created from **Admin → Προσωπικό**.
The staff area is at `https://<domain>/trainer` with a staff trainer account, or
with the optional legacy `TRAINER_PASSWORD`. The entrance tablet is at
`https://<domain>/checkin`.

## 4. Data and backups

There is no data directory any more. Every row — the tenant registry, members,
plans, visits, audit log, media blobs and the `schema_migrations` bookkeeping —
lives in Postgres, in the `nexusfit_pgdata` volume.

Backups are **logical dumps**, not file copies:

- `nexusfit_db_backup` runs `deploy/backup.mjs` on start and every 24 hours. It
  writes one `pg_dump --format=custom` archive per run to `deploy/backups/`,
  owned by the operator with mode `0600` (they contain member data and PIN
  hashes), and deletes archives older than `BACKUP_RETENTION_DAYS` (14).
- The `--format=custom` archive is compressed and restorable with `pg_restore`,
  whole or selectively (`--table=members`).
- The sidecar connects as `nexusfit_owner`, because `pg_dump` sets
  `row_security = off` and a non-privileged role either errors out or, worse,
  writes an archive with rows filtered by a tenant policy.

**Copy backups off the server** (`rsync`, `restic`, a Hetzner Storage Box) and
encrypt them. A backup that only exists on the same VPS is not a backup.

### Restoring a backup

> **A backup nobody has restored is not a backup.** Do the drill in §5 before
> you need it for real.

```bash
# 1. Stop the app so nothing writes while the database is replaced.
docker compose --env-file deploy/.env -f deploy/docker-compose.yml stop nexusfit_app caddy

# 2. Take a safety dump of the CURRENT state first. If the restore is the wrong
#    file, this is the only way back.
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm --entrypoint sh db_backup -c \
  'pg_dump -Fc --no-owner --no-password -f /backups/pre-restore-$(date -u +%Y%m%dT%H%M%SZ).dump'

# 3. Drop and recreate an empty database, then restore into it.
#    pg_restore into a NON-EMPTY database half-applies: it reports one error per
#    existing object and exits non-zero while having restored a partial schema.
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  exec -T postgres psql -U "$POSTGRES_USER" -d postgres \
  -c "DROP DATABASE IF EXISTS nexusfit" -c "CREATE DATABASE nexusfit OWNER $POSTGRES_USER"

docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm --entrypoint sh db_backup -c \
  'pg_restore --no-owner --no-privileges --exit-on-error -d "$PGDATABASE" /backups/nexusfit-<timestamp>.dump'

# 4. Re-apply the grants. A dump carries the tables but the role grants and RLS
#    policies are re-asserted by the migrations; with --no-owner/--no-privileges
#    above they are NOT in the archive, so re-run the runner (it is idempotent and
#    skips already-applied versions).
docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
  run --rm migrate node deploy/migrate.mjs

# 5. Start the app and verify.
docker compose --env-file deploy/.env -f docker-compose.yml start nexusfit_app caddy
curl -fsS https://<domain>/api/health
```

If `psql`/`pg_restore` are not installed on the host, every command above runs
inside the containers, which is why they are written that way.

## 5. Prove the backup restores (the drill)

Run this once a quarter, or after any change to the backup setup. It restores the
newest dump into a **scratch** database on the same server, so production is
never touched:

```bash
DC="docker compose --env-file deploy/.env -f deploy/docker-compose.yml"

# Newest archive
$DC run --rm --entrypoint sh db_backup -c 'ls -1t /backups/nexusfit-*.dump | head -1'

# Restore it into a scratch database
$DC exec -T postgres psql -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE IF EXISTS restore_drill"
$DC exec -T postgres psql -U "$POSTGRES_USER" -d postgres -c "CREATE DATABASE restore_drill OWNER $POSTGRES_USER"
$DC run --rm --entrypoint sh db_backup -c \
  'latest=$(ls -1t /backups/nexusfit-*.dump | head -1); pg_restore --no-owner --no-privileges --exit-on-error -d restore_drill "$latest"'

# Row counts in the drill vs production. These must MATCH.
for db in nexusfit restore_drill; do
  echo "== $db"
  $DC exec -T postgres psql -U "$POSTGRES_USER" -d "$db" -tAc \
    "select 'members', count(*) from members
     union all select 'visits', count(*) from visits
     union all select 'tenants', count(*) from tenants
     union all select 'schema_migrations', count(*) from schema_migrations"
done

# Clean up
$DC exec -T postgres psql -U "$POSTGRES_USER" -d postgres -c "DROP DATABASE restore_drill"
```

A drill passes only when the counts match **and** `pg_restore` exited 0. An
archive that restores zero rows is the failure mode this drill exists to catch —
it looks like a backup file, it has a plausible size, and it is worthless.

## 6. Updating

```bash
git pull
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

The `migrate` service runs again and applies only the new versions, before the
app is recreated. If a migration fails, the app is not restarted: fix the
migration and re-run `up -d`, or roll the image back and restore a dump.

Environment changes require a rebuild only for `NEXT_PUBLIC_*` values (they are
inlined at build time). Everything else is read at runtime — but note that the
compose file passes environment to a container only when it is recreated, so
`up -d` after editing `deploy/.env` is what applies it.

## 7. Preview builds (optional)

The Docker build hides the theme switcher by default; opt in with:

```bash
NEXT_PUBLIC_THEME_PREVIEW=1 docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
```

Then the floating «Θέμα» control and `?theme=sand|volt|coastal` work. Keep this
off on the final public deployment, then rebuild with `0`.

## 8. Operational notes

- **Scaling.** Postgres removes the old single-writer constraint, so more than one
  app process is now possible. But the rate limiter is still an in-memory,
  per-process map: with N processes the effective limits are N× the documented
  values, and they do not share state. Scale with that in mind rather than
  assuming linear capacity. The compose stack runs one app container.
- **Connections.** Each app process opens up to `DATABASE_POOL_MAX` connections
  (default 10). Postgres allows 100 by default; N processes × pool must stay
  under it, with room for the migration client and the nightly `pg_dump`.
- **Rate limits** apply to member login (20/min per IP, 5/min per member code),
  admin login (5/min per IP) and lead submissions (5 per 10 min per IP).
- **scrypt is synchronous.** A burst of logins blocks the event loop; this is
  fine for a single gym, not for high concurrency.
- **Docker logs** are capped (10 MB × 3 for app-facing services, 5 MB × 2 for
  sidecars) so the disk cannot fill.
- **Healthcheck** hits `/api/health`; Caddy and the cron jobs wait for it.
- **Demo credentials** are never seeded unless `DEMO_MODE=1` is set. Do not set
  it in `deploy/.env`.
- **Password rotation** — the legacy admin/trainer passwords are hashed when the
  default tenant is first seeded. Changing the variables in `deploy/.env` later
  does not update the stored hashes; rotate them explicitly with
  `npm run tenant:password -- default admin '<new>'` (or `trainer`) — run
  `docker compose run --rm migrate node scripts/set-tenant-password.mjs ...`
  inside the stack. Named staff account passwords are changed from
  **Admin → Προσωπικό**, which invalidates that account's sessions immediately.
- **Database password rotation** — `POSTGRES_APP_PASSWORD` is only read on the
  FIRST initialisation of an empty volume. To rotate later:
  `ALTER ROLE nexusfit_app PASSWORD '...'`, update `DATABASE_URL` (and/or
  `POSTGRES_PASSWORD`), then `docker compose up -d` to recreate the app container.
  Migrating the app to a new DSN requires no downtime if you rotate and recreate
  in that order.
- **Staff offboarding** — deactivate or permanently delete the staff account
  from **Admin → Προσωπικό**. Deletion removes name, email, password hash,
  permissions and sessions; the legacy owner credential remains available.
- **Audit log** — staff/admin logins and writes are retained for 12 months and
  purged by `POST /api/cron/retention`. Staff deletion anonymizes the actor
  fields. It lives in Postgres and is covered by the dumps.
- **Never run `docker compose down -v`** unless you intend to delete the
  `nexusfit_pgdata` volume, which IS the gym: every tenant, member, plan, visit,
  media blob and audit row.

## 9. Security checklist

- `chmod 600 deploy/.env` — it holds the database passwords, the legacy
  admin/trainer passwords and the session secret.
- Use `openssl rand -hex 32` for `SESSION_SECRET`, `ACCESS_CONTROL_KEY` and
  `CRON_SECRET`; use a long random `ADMIN_PASSWORD` and `TRAINER_PASSWORD`
  (16+ characters), and `openssl rand -hex 24` for both database passwords. The
  server logs a `[security]` warning at boot when one is missing or short.
- **Verify the app is not a superuser.** This is the single most important
  check in this document:
  ```bash
  docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
    exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
    "select rolname, rolsuper, rolcreatedb, rolcreaterole from pg_roles where rolname = 'nexusfit_app'"
  ```
  Expect `nexusfit_app | f | f | f`. If `rolsuper` is `t`, every RLS policy is
  being bypassed and every gym can read every other gym's data.
- Confirm RLS is actually forced, not merely enabled:
  ```bash
  docker compose --env-file deploy/.env -f deploy/docker-compose.yml \
    exec -T postgres psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc \
    "select relname, relrowsecurity, relforcerowsecurity from pg_class
     where relname in ('members','visits','audit_log') order by relname"
  ```
  Both booleans must be `t` for every tenant table.
- The entrance scanner sends QR tokens to `/api/access/scan` with the
  `x-access-key` header. Set `ACCESS_CONTROL_KEY` before enabling the device;
  without it QR access is disabled. `reentryCooldownMinutes` defaults to **0**;
  duplicate/quick re-entry anomalies are shown in **Admin → Πρόσβαση** and raise
  an alarm above one event per rolling 7 days.
- The trainer area lives at `/trainer` (permission-based: occupancy, member
  profiles, plans and visits, desk check-in/out, optional announcements/schedule)
  and the entrance tablet at `/checkin`. Share those URLs with staff, not with
  the public site. Permissions are enforced server-side.
- Copy backups **off the server** and encrypt them (restic, borg, or an
  encrypted Hetzner Storage Box). They contain member data and PIN hashes.
- Keep the host patched (`unattended-upgrades` or regular `apt upgrade`) and
  expose only 22/80/443.
- Optionally put Cloudflare's free proxy in front for DDoS/WAF; keep Caddy's
  TLS mode on Full (strict).
- Not implemented yet: a Content-Security-Policy (Next injects inline RSC
  scripts, so it needs nonces) and two-factor authentication for `/admin`.
