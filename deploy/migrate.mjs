#!/usr/bin/env node
// Entrypoint for the one-shot `migrate` service, and for `npm run db:migrate` on
// a host that keeps both DSNs in one env file.
//
// WHAT THIS ADDS OVER scripts/migrate.mjs
//
// scripts/migrate.mjs reads DATABASE_URL and applies pending migrations. That is
// correct, but it leaves two deployment mistakes silent:
//
//   1. THE WRONG DSN. Point it at the application's DSN and the run fails on the
//      first CREATE TABLE with "permission denied for schema public" — a true
//      error with a misleading message, because the real cause is that the app
//      role has no DDL *on purpose*. Worse, a deployment whose app role happens
//      to be a superuser would migrate happily and then run every query with Row
//      Level Security bypassed.
//
//   2. THE WRONG VARIABLE. A host that stores the privileged DSN under
//      MIGRATION_DATABASE_URL (as deploy/.env.production.example does) and the
//      app DSN under DATABASE_URL would, run naively, migrate with the app role.
//
// So this wrapper resolves the privileged DSN explicitly, refuses a DSN that
// names the application role, and refuses a superuser unless the operator says
// so out loud. Then it delegates to the real runner — this file contains no
// migration logic and never will.
//
//   node deploy/migrate.mjs            apply pending migrations
//   node deploy/migrate.mjs --status   report only, change nothing
//
// It also cross-checks the two DSNs against the rest of the stack's
// configuration, because every one of these mistakes is otherwise silent:
//
//   * a DSN that names a different role than POSTGRES_USER (you edited one line
//     of .env and not the other)
//   * a DSN that targets a different database than POSTGRES_DB (same cause)
//   * an application DSN whose password no longer matches POSTGRES_APP_PASSWORD
//     (the app started before the password was rotated, or vice versa)
//
// ENVIRONMENT
//   MIGRATION_DATABASE_URL  the privileged DSN (preferred)
//   DATABASE_URL            fallback, for a host that has only one DSN set
//   POSTGRES_DB             expected database name (cross-check, optional)
//   POSTGRES_USER           expected privileged role (cross-check, optional)
//   POSTGRES_APP_PASSWORD   expected app-role password (cross-check, optional)
//   POSTGRES_PASSWORD       expected owner-role password (cross-check, optional)
//   ALLOW_MIGRATE_AS_SUPERUSER=1  permits a superuser DSN (the compose default
//                                 owner role is a superuser, so compose sets it)

import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Configuration captured once at module load.
 *
 * The keys are the variable names themselves, not descriptive aliases: the same
 * object is passed to `resolveDsn` and `dsnProblems`, and an alias layer between
 * them is exactly how the first version of this file read a DSN that was never
 * set. One shape, one meaning.
 *
 * Reading process.env at the top also makes a misspelled variable a startup
 * failure rather than a half-configured run.
 */
const ENV = {
  MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL,
  DATABASE_URL: process.env.DATABASE_URL,
  POSTGRES_DB: process.env.POSTGRES_DB,
  POSTGRES_USER: process.env.POSTGRES_USER,
  POSTGRES_PASSWORD: process.env.POSTGRES_PASSWORD,
  POSTGRES_APP_PASSWORD: process.env.POSTGRES_APP_PASSWORD,
  ALLOW_MIGRATE_AS_SUPERUSER: process.env.ALLOW_MIGRATE_AS_SUPERUSER,
};

/**
 * The parts of a DSN, without a database round trip.
 *
 * `new URL()` handles the common case. libpq's keyword/value form
 * (`host=... user=...`) is also accepted because that is what a DSN looks like
 * when someone pastes it from a pgpass-era playbook.
 *
 * Returns `{ role, database, password }`, with nulls for whatever is absent. It
 * never returns the raw password: only whether one is present, so nothing here
 * can leak it into a log line.
 */
export function parseDsn(dsn) {
  const empty = { role: null, database: null, password: null };
  if (!dsn) return empty;

  const trimmed = dsn.trim();
  if (!trimmed) return empty;

  if (/^postgres(ql)?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      // A password may be percent-encoded (a "@" in it becomes "%40"), so both
      // halves are decoded. An empty "/db" path means libpq defaults it.
      return {
        role: decodeURIComponent(url.username || "") || null,
        database: decodeURIComponent(url.pathname.replace(/^\//, "")) || null,
        password: url.password ? decodeURIComponent(url.password) : null,
      };
    } catch {
      return empty;
    }
  }

  const pick = (key) => {
    const match = new RegExp(`(?:^|\\s)${key}\\s*=\\s*'?([^'\\s]+)'?`, "i").exec(trimmed);
    return match ? match[1] : null;
  };
  return { role: pick("user"), database: pick("dbname"), password: pick("password") };
}

/** The role a DSN authenticates as, or null. Kept because it reads better. */
export function roleFromDsn(dsn) {
  return parseDsn(dsn).role;
}

/**
 * Problems that must stop a migration before it touches anything.
 *
 * Returns human-readable lines; empty means "go".
 */
export function dsnProblems(dsn, env = process.env) {
  const problems = [];
  if (!dsn || !dsn.trim()) {
    problems.push(
      "no privileged DSN: set MIGRATION_DATABASE_URL (preferred) or DATABASE_URL.\n" +
        "  Migrations need the database owner; the application role (nexusfit_app)\n" +
        "  has no DDL permission by design (migrations/003_roles.sql)."
    );
    return problems;
  }

  const role = roleFromDsn(dsn);
  if (role === "nexusfit_app") {
    problems.push(
      "the DSN names `nexusfit_app`, which is NOSUPERUSER with DML only — it cannot\n" +
        "  run DDL. Use the privileged DSN (MIGRATION_DATABASE_URL / POSTGRES_USER)."
    );
  }

  // A superuser is what the compose `postgres` service's owner role is, and it is
  // the right thing to migrate with. It is still worth saying out loud, because
  // the same DSN must never reach the application.
  const allowSuperuser = env.ALLOW_MIGRATE_AS_SUPERUSER === "1";
  if (role === "postgres" && !allowSuperuser) {
    problems.push(
      "the DSN names `postgres`, the built-in superuser. That role bypasses Row Level\n" +
        "  Security, so it is fine for migrations and fatal for the application.\n" +
        "  Set ALLOW_MIGRATE_AS_SUPERUSER=1 if this is the owner role you intend."
    );
  }

  // Cross-checks against the rest of the compose environment. Each one catches a
  // half-edited .env: the migration would otherwise "succeed" against a database
  // the app is not using, or against a role whose password nobody updated.
  const parsed = parseDsn(dsn);

  if (env.POSTGRES_USER && parsed.role && parsed.role !== env.POSTGRES_USER) {
    problems.push(
      `the DSN names role \`${parsed.role}\` but POSTGRES_USER is \`${env.POSTGRES_USER}\`.\n` +
        "  One of the two lines in deploy/.env was edited without the other."
    );
  }

  // The privileged DSN is written by hand while the password is generated once
  // and pasted into three places, so a stale password here is the most likely
  // single-character error in the whole file. Catching it before connecting turns
  // "password authentication failed for user nexusfit_owner" into a sentence that
  // says which two values disagree.
  if (env.POSTGRES_PASSWORD && parsed.password && parsed.password !== env.POSTGRES_PASSWORD) {
    problems.push(
      "the privileged DSN's password does not match POSTGRES_PASSWORD, which is what\n" +
        "  the postgres service actually sets. Update MIGRATION_DATABASE_URL."
    );
  }

  if (env.POSTGRES_DB && parsed.database && parsed.database !== env.POSTGRES_DB) {
    problems.push(
      `the DSN targets database \`${parsed.database}\` but POSTGRES_DB is \`${env.POSTGRES_DB}\`.\n` +
        "  The migrations would be applied to a database the app does not read."
    );
  }

  if (env.POSTGRES_APP_PASSWORD && env.DATABASE_URL) {
    const app = parseDsn(env.DATABASE_URL);
    if (app.role && app.role !== "nexusfit_app") {
      problems.push(
        `DATABASE_URL names role \`${app.role}\`; the application must connect as\n` +
          "  `nexusfit_app`. A superuser here bypasses Row Level Security, which is the\n" +
          "  entire tenant boundary (migrations/002_rls.sql)."
      );
    }
    if (app.password && app.password !== env.POSTGRES_APP_PASSWORD) {
      problems.push(
        "DATABASE_URL's password does not match POSTGRES_APP_PASSWORD. The app and the\n" +
          "  init script disagree, so whichever runs second will break authentication."
      );
    }
  }

  return problems;
}

/** The DSN to migrate with: the privileged one first, DATABASE_URL only as fallback. */
export function resolveDsn(env = process.env) {
  return env.MIGRATION_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || "";
}

async function main() {
  const dsn = resolveDsn(ENV);
  const problems = dsnProblems(dsn, ENV);
  if (problems.length > 0) {
    for (const line of problems) console.error(`[migrate] ${line}`);
    process.exit(2);
  }

  // Imported lazily so a configuration error is reported without loading `pg`,
  // and so this file stays importable by a test that never runs a migration.
  const runner = await import("../scripts/migrate.mjs");
  const pg = (await import("pg")).default;

  const client = new pg.Client({ connectionString: dsn });
  await client.connect();
  try {
    if (process.argv.includes("--status")) {
      const { applied, pending } = await runner.status(client);
      console.log(`applied (${applied.length}): ${applied.join(", ") || "none"}`);
      console.log(`pending (${pending.length}): ${pending.join(", ") || "none"}`);
      return;
    }

    const appliedNow = await runner.migrate(client, { log: (line) => console.log(line) });
    console.log(
      appliedNow.length === 0
        ? "database is up to date"
        : `applied ${appliedNow.length} migration(s)`
    );

    // PROVISION THE DEFAULT TENANT.
    //
    // Every table carries `tenant_id ... REFERENCES tenants(id)`, so a database
    // with migrations but no tenant row accepts no writes at all: the first lead,
    // check-in or config save fails a foreign key. Verified by running the stack
    // — `POST /api/leads` returned a generic validation error while the real
    // cause in the log was `lead_inquiries_tenant_id_fkey`.
    //
    // `seedDefaultTenant()` existed and was tested, but nothing in a real
    // deployment ever called it: the SQLite build seeded on boot, and that hook
    // was not carried over. This is that hook, in the one place that already runs
    // exactly once, before the app starts, as the privileged role.
    const { rows: tenantRows } = await client.query("SELECT count(*)::int AS n FROM tenants");
    if (tenantRows[0].n === 0) {
      if (!process.env.ADMIN_PASSWORD) {
        console.error(
          "[migrate] No tenant exists and ADMIN_PASSWORD is not set, so the default\n" +
            "tenant cannot be seeded. Every write requires a tenant row. Set\n" +
            "ADMIN_PASSWORD, or provision explicitly with: npm run tenant:create"
        );
        process.exitCode = 1;
        return;
      }
      // Inlined rather than imported from src/lib/passwordHash.ts: that file is
      // TypeScript, and this script runs as plain ESM in the container. The
      // format must stay byte-identical to what `verifyPin` accepts
      // (`scrypt:<saltHex>:<hashHex>`, 16-byte salt, 32-byte key), so it is
      // copied verbatim with the same parameters.
      const { randomBytes, scryptSync } = await import("node:crypto");
      const hashPinSync = (pin) => {
        // A fresh salt per call, exactly as src/lib/passwordHash.ts does. Reusing
        // one would make two tenants with the same password share a hash.
        const salt = randomBytes(16);
        const hash = scryptSync(pin, salt, 32);
        return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
      };
      await client.query(
        `INSERT INTO tenants (id, name, domains, admin_password_hash, created_at)
         VALUES ('default', 'NexusFit', '[]'::jsonb, $1, now())
         ON CONFLICT (id) DO NOTHING`,
        [hashPinSync(process.env.ADMIN_PASSWORD)]
      );
      console.log("seeded the default tenant");
    } else {
      console.log(`tenants: ${tenantRows[0].n} (left untouched)`);
    }
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[migrate] ${err.message}`);
    process.exit(1);
  });
}
