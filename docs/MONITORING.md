# Monitoring Guide

## Uptime probe

- Probe `GET /api/health` every 60s. Expect HTTP 200 with body
  `{"success":true,"ok":true,"uptime":…,"timestamp":…}`.
- The endpoint performs no DB access, so a 200 means the app process itself is up.
  It says nothing about the database — a process with an unreachable Postgres still
  answers 200 here. The daily authenticated check below is the cheapest proxy.
- Free options: [UptimeRobot](https://uptimerobot.com) (50 monitors, 5-min interval
  free tier) or a Hetzner status-page check with 60s interval.

## Daily authenticated check

- Once per day, call `GET /api/admin/config` **without** a cookie and expect HTTP 401.
  A non-401 response means the auth layer is broken.
- Can be a scheduled curl from any box:
  `curl -m 5 -s -o /dev/null -w '%{http_code}' https://YOUR-DOMAIN/api/admin/config` → expect `401`.

## Log rotation

- **Docker:** already configured — every service in `deploy/docker-compose.yml`
  carries a `logging:` block, defined once as the `x-logging` / `x-sidecar-logging`
  anchors and merged in with `logging: *app-logging` (or `*sidecar-logging`).
  App-facing services keep 3×10 MB, the sidecars 2×5 MB. Editing the anchor is how
  you change it; do not add a second `logging:` block to a service that already
  inherits one.
- **PM2:** `pm2 install pm2-logrotate` (defaults: 10MB per file, rotation enabled).

## Disk watch

- Watch the Postgres data directory/volume (`nexusfit_pgdata` in the compose
  stack), not a `data/` folder — there is no `data/` folder any more. It grows with
  members, plans, visits, the audit log and uploaded media (which is stored in the
  database as `BYTEA`, so photos count against the same volume). Every additional
  gym adds rows, not files.
- Watch the `deploy/backups/` folder — ensure `pg_dump` archives land and old ones
  prune. Each archive is the whole database, so its size tracks the volume above.

## Backups

### Docker (default)

The `db_backup` sidecar runs `deploy/backup.mjs` every 24 h and writes one
`pg_dump --format=custom` archive of the **whole** database — that includes every
tenant, because they share it. Archives older than `BACKUP_RETENTION_DAYS` are
deleted. It is configured in `docker-compose.yml`:

| Variable | Default | Meaning |
|---|---|---|
| `BACKUP_DIR` | `/backups` | Archive destination (bind-mounted to `deploy/backups/`) |
| `BACKUP_RETENTION_DAYS` | `14` | Archives older than this are deleted |

The connection comes from the standard libpq variables (`PGHOST`, `PGPORT`,
`PGDATABASE`, `PGUSER`, `PGPASSWORD`), which compose derives from the
`POSTGRES_*` values. The role matters: the sidecar runs as the owner
(`POSTGRES_USER`), never as `nexusfit_app`. `pg_dump` sets `row_security = off`,
and the app role is subject to the row policy, so a dump taken as it either errors
out or writes an archive with rows silently missing. `backup.mjs` refuses that role
rather than producing a bad file.

Check it with `docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs db_backup`.

**A backup nobody restored is not a backup.** Rehearse the restore once against a
scratch database:
`pg_restore -d <scratch> --no-owner --no-privileges deploy/backups/<file>.dump`,
then compare row counts. Note that restoring an archive does **not** create the
`nexusfit_app` role with its password — that is `deploy/postgres/init-app-role.sh`
on first boot, or an explicit `ALTER ROLE ... PASSWORD` — so a restored database
needs that step before the app can connect.

### Non-Docker hosts

- Use `deploy/backup-db.sh` from cron. It needs the libpq environment, and it must
  name the owner/migration role — it refuses `PGUSER=nexusfit_app` outright:
  ```
  15 3 * * * PGHOST=127.0.0.1 PGDATABASE=nexusfit PGUSER=nexusfit_owner \
    PGPASSFILE=/etc/nexusfit/pgpass \
    /bin/bash /opt/nexusfit/deploy/backup-db.sh /var/backups/nexusfit \
    >> /var/log/nexusfit-backup.log 2>&1
  ```
- It defaults to `./backups`, writes `0600` under `umask 077`, writes each archive
  under a `.part` name and renames only after a non-empty size check, and prunes
  archives older than 14 days. Pass a directory as the first argument to override.
- Prefer `PGPASSFILE` over an inline `PGPASSWORD`: `ps` shows a process's
  environment to the same user.
