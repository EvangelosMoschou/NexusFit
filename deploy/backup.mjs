#!/usr/bin/env node
// Logical Postgres backups: one `pg_dump -Fc` file per run, pruned by age.
//
// WHY pg_dump AND NOT A FILE COPY
//
// Under SQLite this script ran `VACUUM INTO` on each `.db` file under DATA_DIR —
// a consistent, single-file snapshot. Postgres has no such per-file object:
// copying `/var/lib/postgresql/data` is a torn copy of a running cluster, and
// restoring one would be a corruption incident, not a restore. The supported
// equivalent is a logical dump.
//
// `-Fc` is the custom archive format: compressed by default (zlib, level
// controlled by the server's `default_toast_compression`/`-Z`), restorable whole
// with `pg_restore -d ... <file>`, and restorable *selectively* — one table, one
// schema, or data-only — which is what makes it useful during an incident
// rather than only during a disaster.
//
// TWO ROLES, ONE OF THEM PRIVILEGED
//
// The app connects as `nexusfit_app`, which is NOSUPERUSER and therefore
// subject to every Row Level Security policy. A dump taken as that role would
// either fail or, worse, succeed with rows silently filtered by whichever
// tenant variable happened to be set — a backup that looks fine and restores an
// incomplete database. pg_dump runs with `row_security = off`, which makes the
// app role ERROR OUT instead of producing that file, so this script connects as
// the privileged migration/owner role (POSTGRES_USER in docker-compose.yml) and
// refuses to guess.
//
// THE PASSWORD IS NEVER LOGGED
//
// libpq reads PGPASSWORD from the environment, so the password never reaches an
// argv (visible in `ps` to every user on the host) nor a log line. This script
// passes the environment through untouched and prints only the command NAME.
//
// CONFIGURATION (all from the environment; nothing is read from disk)
//   PGHOST, PGPORT, PGDATABASE, PGUSER, PGPASSWORD   standard libpq variables
//   BACKUP_DIR               where snapshots are written (default /backups)
//   BACKUP_RETENTION_DAYS    snapshots older than this are deleted (default 14)
//
// EXIT CODES: 0 success, 1 the dump failed, 2 configuration is missing.
// A non-zero exit is what the compose sidecar logs and what a cron wrapper should
// alert on. Silent success is the failure mode this script exists to avoid.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Backups contain member data and PIN hashes: owner-only, from the first byte. */
const UMASK = 0o077;

/**
 * The client tool that actually produces the file.
 *
 * Not configurable on purpose: this image is built FROM postgres:17-alpine, so
 * the binary on PATH is always the version that matches the server. Pointing it
 * at something else is how you get a dump that looks fine and restores nothing.
 */
const DUMP_BIN = "pg_dump";

/** Files this script owns in BACKUP_DIR. Anything else is left alone. */
const SNAPSHOT_PATTERN = /^nexusfit-.*\.dump$/;

/**
 * The libpq variables a dump needs, with the ones that have no safe default
 * listed as required.
 *
 * PGPASSWORD is intentionally NOT required here: a `.pgpass` file or peer
 * authentication is a legitimate deployment, and demanding the variable would
 * break it. libpq reports the real failure if authentication is missing.
 */
const REQUIRED = ["PGHOST", "PGDATABASE", "PGUSER"];

function fail(code, message) {
  console.error(`[backup] ${message}`);
  process.exit(code);
}

/** A filesystem-safe, sortable timestamp: 2026-11-27T13-30-00-000Z. */
function stamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, "-");
}

function parseRetentionDays(raw) {
  const days = Number(raw ?? "14");
  if (!Number.isFinite(days) || days <= 0) {
    throw new Error(`BACKUP_RETENTION_DAYS must be a positive number, got "${raw}"`);
  }
  return days;
}

/**
 * The environment pg_dump runs with.
 *
 * Everything libpq understands is inherited (PGPASSWORD included, so the
 * password is available without ever being placed on a command line). PGCONNECT_
 * TIMEOUT defaults to 30s so a partitioned database fails the run instead of
 * hanging the sidecar forever.
 */
function dumpEnv(env = process.env) {
  const out = { ...env };
  if (!out.PGCONNECT_TIMEOUT) out.PGCONNECT_TIMEOUT = "30";
  return out;
}

/**
 * Verifies the configuration a dump needs, without connecting.
 *
 * Returns a list of human-readable problems; empty means "good to try". Kept
 * separate from main() so a test can assert the requirements without a server.
 */
export function configProblems(env = process.env) {
  const problems = [];
  for (const name of REQUIRED) {
    const value = env[name];
    if (!value || !String(value).trim()) {
      problems.push(`${name} is not set (pg_dump needs it to reach the database)`);
    }
  }
  const user = env.PGUSER?.trim();
  if (user === "nexusfit_app") {
    problems.push(
      "PGUSER is nexusfit_app, which is NOSUPERUSER and therefore filtered by Row Level " +
        "Security; pg_dump would fail or produce an incomplete archive. Use the privileged " +
        "migration/owner role (POSTGRES_USER), not the application's DSN."
    );
  }
  if (!env.PGPASSWORD && !env.PGPASSFILE && !env.PGHOST?.startsWith("/")) {
    // Not fatal: trust/peer auth exists. Say so loudly rather than fail, because
    // a false positive here would disable backups entirely.
    console.warn(
      "[backup] no PGPASSWORD/PGPASSFILE set; relying on .pgpass or trust authentication"
    );
  }
  return problems;
}

/**
 * Builds the pg_dump argument vector.
 *
 * `--no-password` makes a missing credential fail immediately instead of
 * blocking on an interactive password prompt that nothing will ever answer —
 * which is exactly how a containerised backup job hangs for a day.
 *
 * `--clean --if-exists` is NOT used: the archive is restored into a scratch or
 * emptied database, and a dump that carries DROP statements is a foot-gun for
 * `pg_restore` against a live one.
 */
export function dumpArgs(target) {
  return [
    "--format=custom",
    "--no-password",
    "--no-owner",
    "--no-privileges",
    // Add the schema_migrations rows and the tenant registry, which are ordinary
    // tables; nothing is excluded on purpose — a partial backup of a multi-tenant
    // database is how one gym silently disappears.
    "--file",
    target,
  ];
}

/** Deletes snapshots older than `retentionDays`. Returns the removed paths. */
export function prune(outDir, retentionDays, now = Date.now()) {
  const cutoff = now - retentionDays * 24 * 60 * 60 * 1000;
  const removed = [];
  for (const entry of fs.readdirSync(outDir)) {
    if (!SNAPSHOT_PATTERN.test(entry)) continue;
    const full = path.join(outDir, entry);
    const stat = fs.statSync(full);
    if (stat.mtimeMs < cutoff) {
      fs.unlinkSync(full);
      removed.push(full);
    }
  }
  return removed;
}

/** Runs pg_dump for one database. Returns the written path. */
export function dump(outDir, env = process.env) {
  const problems = configProblems(env);
  if (problems.length > 0) {
    throw new Error(problems.join("\n"));
  }

  const target = path.join(outDir, `nexusfit-${env.PGDATABASE}-${stamp()}.dump`);
  const args = dumpArgs(target);

  const result = spawnSync(DUMP_BIN, args, {
    env: dumpEnv(env),
    stdio: ["ignore", "inherit", "inherit"],
  });

  if (result.error) {
    throw new Error(
      `could not run ${DUMP_BIN}: ${result.error.message}. On a host, install the ` +
        `postgresql-client package whose major version matches the server's; the ` +
        `compose backup image is built FROM postgres:17-alpine and already has it.`
    );
  }
  if (result.status !== 0) {
    // pg_dump may leave a truncated file behind on failure. A partial archive
    // that later passes an "is there a backup?" check is worse than no file.
    fs.rmSync(target, { force: true });
    throw new Error(`${DUMP_BIN} exited with status ${result.status}`);
  }

  // Belt and braces: umask already made this owner-only.
  fs.chmodSync(target, 0o600);

  const size = fs.statSync(target).size;
  if (size === 0) {
    fs.rmSync(target, { force: true });
    throw new Error(`${DUMP_BIN} produced an empty archive; refusing to leave it in place`);
  }

  return { target, size };
}

function main() {
  process.umask(UMASK);

  const outDir = process.env.BACKUP_DIR || "/backups";
  fs.mkdirSync(outDir, { recursive: true, mode: 0o700 });

  let retentionDays;
  try {
    retentionDays = parseRetentionDays(process.env.BACKUP_RETENTION_DAYS);
  } catch (err) {
    fail(2, err.message);
  }

  const problems = configProblems();
  if (problems.length > 0) {
    fail(2, `not configured:\n  - ${problems.join("\n  - ")}`);
  }

  let written;
  try {
    written = dump(outDir);
  } catch (err) {
    fail(1, err.message);
  }

  const removed = prune(outDir, retentionDays);
  for (const file of removed) console.log(`[backup] pruned ${path.basename(file)}`);

  console.log(
    `[backup] ok: ${path.basename(written.target)} (${written.size} bytes); ` +
      `${removed.length} pruned, retention ${retentionDays}d`
  );
}

// Only run when invoked directly, so the helpers above stay importable by a test.
// `fileURLToPath` rather than `import.meta.filename`: the backup image is built
// FROM postgres:17-alpine and installs whatever Node that Alpine release ships,
// which is not guaranteed to be recent enough for the newer property.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
