#!/usr/bin/env node
// Sets (or rotates) one tenant's admin or trainer password in the Postgres registry.
//
// Usage:
//   node scripts/set-tenant-password.mjs <tenantId> <admin|trainer> <newPassword>
//
// Example:
//   node scripts/set-tenant-password.mjs default trainer 'a-long-random-value'
//
// The registry is the `tenants` table in the database selected by DATABASE_URL —
// the same one the application uses. The app reads the registry on each request
// (cached for 10 seconds), so no restart is required. Old admin and trainer
// cookies stop working immediately because both are bound to the stored password
// hash: the session tokens are derived from it, so replacing it invalidates every
// session issued under the previous one.
//
// This script only writes a row. The schema is owned by the migrations in
// src/lib/db/postgres/migrations (`npm run db:migrate`); nothing is created or
// altered here, so a missing table is reported rather than half-fixed.
//
// It writes with whatever role DATABASE_URL names. The application role may only
// read the registry (003_roles.sql), so a locked-down deployment runs this with
// the migration/owner role.

import pg from "pg";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, scryptSync } from "node:crypto";

// Same format as src/lib/passwordHash.ts, so the app can verify it.
function hashSecret(secret) {
  const salt = randomBytes(16);
  const hash = scryptSync(secret, salt, 32);
  return `scrypt:${salt.toString("hex")}:${hash.toString("hex")}`;
}

const USAGE =
  "Usage: node scripts/set-tenant-password.mjs <tenantId> <admin|trainer> <newPassword>";

const ROLES = ["admin", "trainer"];

/** The password column for a role. Fixed strings, never interpolated input. */
const PASSWORD_COLUMN = {
  admin: "admin_password_hash",
  trainer: "trainer_password_hash",
};

/** The DSN, failing with the same actionable message the app gives. */
export function databaseUrl() {
  const url = process.env.DATABASE_URL;
  if (!url || !url.trim()) {
    throw new Error(
      "DATABASE_URL is not set. NexusFit stores its data in Postgres; set DATABASE_URL " +
        "(e.g. postgres://nexusfit_app:...@localhost:5432/nexusfit) — see deploy/.env.production.example."
    );
  }
  return url.trim();
}

/**
 * Turns a driver error into the sentence an operator can act on.
 *
 * Same three failures the provisioning CLI can hit: migrations not applied, a
 * role allowed to read the registry but not write it, and an unreachable server.
 */
function describeFailure(err) {
  if (err?.code === "42P01") {
    return "The tenants table does not exist yet. Apply the migrations first: npm run db:migrate";
  }
  if (err?.code === "42501") {
    return (
      "Permission denied updating the tenants table. Rotate passwords with a role that may " +
      "write the registry (the application role may only read it — see 003_roles.sql)."
    );
  }
  if (err?.code === "ECONNREFUSED" || err?.code === "ENOTFOUND") {
    return `Cannot reach Postgres at DATABASE_URL: ${err.message}`;
  }
  return err?.message ?? String(err);
}

/**
 * Rotates one tenant's admin or trainer password.
 *
 * Takes the connection as an argument, so the CLI (a single `pg.Client`) and a
 * test (PGlite) drive the same code. Returns a result object rather than throwing
 * or calling `process.exit`.
 *
 * The role picks the column, and the column is looked up in a fixed table rather
 * than interpolated from the argument — the value is already constrained to
 * `admin`/`trainer`, but keeping the SQL literal unreachable from input means a
 * later refactor cannot turn this into an injection.
 */
export async function setTenantPassword(db, tenantIdArg, role, password) {
  if (!tenantIdArg || !role || !password || !ROLES.includes(role)) {
    return { ok: false, reason: "usage", message: USAGE };
  }

  const tenantId = String(tenantIdArg).trim().toLowerCase();
  const column = PASSWORD_COLUMN[role];

  const tenant = await db.query("SELECT id FROM tenants WHERE id = $1", [tenantId]);
  if (tenant.rows.length === 0) {
    return {
      ok: false,
      reason: "not-found",
      message: `Tenant "${tenantId}" does not exist. Provision it first: npm run tenant:create`,
    };
  }

  // RETURNING proves the row was written: the tenant was read a moment ago, so
  // an empty result means it was deleted in between rather than that nothing had
  // to change.
  const updated = await db.query(`UPDATE tenants SET ${column} = $1 WHERE id = $2 RETURNING id`, [
    hashSecret(password),
    tenantId,
  ]);
  if (updated.rows.length === 0) {
    return {
      ok: false,
      reason: "not-found",
      message: `Tenant "${tenantId}" does not exist. Provision it first: npm run tenant:create`,
    };
  }

  return { ok: true, tenantId, role };
}

/** Parses argv, writes the row, and reports the result. Returns an exit code. */
export async function main(argv = process.argv.slice(2)) {
  const [tenantIdArg, role, password] = argv;

  if (!tenantIdArg || !role || !password || !ROLES.includes(role)) {
    console.error(USAGE);
    return 1;
  }

  let client;
  try {
    // One-shot CLI, one connection: `Client` rather than the app's pool, which
    // exists to reuse connections across a long-running server's requests.
    client = new pg.Client({
      connectionString: databaseUrl(),
      connectionTimeoutMillis: 10_000,
    });
    await client.connect();

    const result = await setTenantPassword(client, tenantIdArg, role, password);
    if (!result.ok) {
      console.error(result.message);
      return 1;
    }

    console.log(`Updated the ${result.role} password for tenant "${result.tenantId}".`);
    console.log(
      "Sessions issued under the previous password stopped working; no restart is needed."
    );
    return 0;
  } catch (err) {
    console.error(describeFailure(err));
    return 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}

// Only run when invoked directly, so the exported functions stay importable by a
// test that drives them against an in-process Postgres.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
