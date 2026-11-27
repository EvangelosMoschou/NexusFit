#!/usr/bin/env node
// Applies the Postgres migrations, in order, once each.
//
//   node scripts/migrate.mjs          apply every pending migration
//   node scripts/migrate.mjs --status report what would run, change nothing
//
// WHY THIS EXISTS AND WHY IT IS NOT ON THE BOOT PATH
//
// SQLite applied its DDL idempotently while the application started. That only
// works if exactly one process boots at a time — an assumption that is false
// under PM2 cluster mode and false under Kubernetes, where every replica starts
// simultaneously and `CREATE TABLE IF NOT EXISTS` plus an `ALTER` is a race we
// have already been bitten by once (see `tenants.ts`).
//
// So migrations are a single-writer step, run before the app starts: a Kubernetes
// Job on a pre-install hook, or this script from the deploy pipeline. The
// application connects as `nexusfit_app`, which is NOSUPERUSER and holds no DDL
// permission at all — it cannot alter its own schema even by accident.
//
// Each migration runs inside a transaction together with the row that records it,
// so a failure leaves neither the change nor the record behind, and a retry after
// a crash re-runs exactly the version that did not commit.

import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS_DIR = path.join(ROOT, "src/lib/db/postgres/migrations");

/**
 * Strips a wrapping BEGIN/COMMIT pair from a migration body.
 *
 * The migration files were written to be runnable by hand (`psql -f`), so each
 * opens and closes its own transaction. The runner already wraps every migration
 * in a transaction together with its bookkeeping row, and Postgres does not allow
 * a nested BEGIN — it warns and the inner COMMIT would end the outer transaction
 * early, splitting the DDL from the record that says it ran. So the outer pair is
 * removed here and the runner owns the transaction boundary.
 *
 * Only a leading `BEGIN;` and a trailing `COMMIT;` are removed, and only when
 * they are the outermost statements; anything else is left untouched.
 */
export function stripOuterTransaction(sql) {
  const withoutLeading = sql.replace(/^\s*BEGIN\s*;\s*/i, "");
  return withoutLeading.replace(/\s*COMMIT\s*;\s*$/i, "");
}

/** Ordered migration files. Zero-padded prefixes make lexical order correct. */
export function discoverMigrations(dir = MIGRATIONS_DIR) {
  return readdirSync(dir)
    .filter((name) => name.endsWith(".sql"))
    .sort()
    .map((name) => {
      const version = Number.parseInt(name.split("_")[0], 10);
      if (!Number.isInteger(version)) {
        throw new Error(`Migration "${name}" does not start with a numeric version.`);
      }
      return {
        version,
        name,
        sql: stripOuterTransaction(readFileSync(path.join(dir, name), "utf8")),
      };
    });
}

/**
 * Applies every migration whose version is not yet recorded.
 *
 * Returns the versions applied this run, so a deploy log says what changed
 * rather than only that it succeeded.
 */
export async function migrate(client, { log = () => {} } = {}) {
  // The bookkeeping table itself is created here rather than in 001, because a
  // database that has no migrations applied cannot be asked about them. It is
  // created on the migration connection (the privileged role), never by the app.
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const applied = new Set(
    (await client.query("SELECT version FROM schema_migrations")).rows.map((row) =>
      Number(row.version)
    )
  );

  const appliedNow = [];
  for (const migration of discoverMigrations()) {
    if (applied.has(migration.version)) continue;

    // One transaction per migration, DDL and its record together. Postgres has
    // transactional DDL, which is what makes "either both or neither" true here;
    // MySQL would not give us this.
    await client.query("BEGIN");
    try {
      // `client.query(sql)` with NO parameters uses the simple query protocol,
      // which permits multiple statements. With a parameter array `pg` switches
      // to the extended protocol and rejects the whole body with "cannot insert
      // multiple commands into a prepared statement" - so the body must not be
      // passed as a parameter.
      await client.query(migration.sql);
      await client.query(
        "INSERT INTO schema_migrations (version, name) VALUES ($1, $2)",
        [migration.version, migration.name]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(`Migration ${migration.name} failed: ${err.message}`, { cause: err });
    }

    appliedNow.push(migration.name);
    log(`applied ${migration.name}`);
  }

  return appliedNow;
}

/** Lists applied and pending migrations without changing anything. */
export async function status(client) {
  const exists = await client.query(
    `SELECT to_regclass('public.schema_migrations') IS NOT NULL AS present`
  );
  if (!exists.rows[0]?.present) {
    return { applied: [], pending: discoverMigrations().map((m) => m.name) };
  }
  const rows = await client.query("SELECT version, name FROM schema_migrations ORDER BY version");
  const applied = rows.rows.map((row) => row.name);
  const done = new Set(rows.rows.map((row) => Number(row.version)));
  return {
    applied,
    pending: discoverMigrations()
      .filter((migration) => !done.has(migration.version))
      .map((migration) => migration.name),
  };
}

async function main() {
  const wantsStatus = process.argv.includes("--status");

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error(
      "DATABASE_URL is not set. Migrations run as a privileged role, not as the\n" +
        "application's own (nexusfit_app cannot run DDL by design)."
    );
    process.exit(1);
  }

  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    if (wantsStatus) {
      const { applied, pending } = await status(client);
      console.log(`applied (${applied.length}): ${applied.join(", ") || "none"}`);
      console.log(`pending (${pending.length}): ${pending.join(", ") || "none"}`);
      return;
    }

    const appliedNow = await migrate(client, { log: (line) => console.log(line) });
    console.log(
      appliedNow.length === 0
        ? "database is up to date"
        : `applied ${appliedNow.length} migration(s)`
    );
  } finally {
    await client.end();
  }
}

// Only run when invoked directly, so the functions above stay importable by a
// test that drives them against an in-process Postgres.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
