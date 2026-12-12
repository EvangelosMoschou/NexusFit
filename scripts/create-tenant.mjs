#!/usr/bin/env node
// Creates a tenant (one gym) in the NexusFit Postgres registry.
//
// Usage:
//   node scripts/create-tenant.mjs <id> <name> <domain> <adminPassword> [trainerPassword]
//
// Example:
//   node scripts/create-tenant.mjs iron "Iron Gym" iron.example.com 'S3cret!' 'TrainerS3cret!'
//
// The registry is the `tenants` table in the Postgres database selected by
// DATABASE_URL — the same database the application uses — so this script talks to
// the server instead of a file, and needs neither a build step nor a running app.
//
// The table is owned by the migrations in src/lib/db/postgres/migrations. This
// script creates nothing and alters nothing: Postgres has real migrations and
// they are applied once by `npm run db:migrate`, so provisioning is a pure row
// write. If the table is missing, the error says so rather than creating a
// half-schema behind the migration runner's back.
//
// It writes with whatever role DATABASE_URL names. The application role reads
// the registry to resolve a Host to a tenant; provisioning is the write path, so
// a deployment that locks the app role down to SELECT should run this with the
// migration/owner role instead.
//
// `domains` is JSONB, not a JSON string in a TEXT column: it is bound as a JSON
// string and cast with `$3::jsonb`, which is what makes the value a real array
// for the GIN index (`tenants_domains_idx`) and for the app's Host lookup.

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
  "Usage: node scripts/create-tenant.mjs <id> <name> <domain> <adminPassword> [trainerPassword]";

// Tenant ids appear in URLs and in the audit log, so they are restricted to
// hostname-safe characters: 2-39 of a-z, 0-9 or "-".
const TENANT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,38}$/;

export function normalizeTenantId(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase();
}

/**
 * One host, the way the application compares it.
 *
 * Mirrors `normalizeHost` in src/lib/tenants.ts: the request's `Host` header has
 * its port stripped and is lower-cased before the registry lookup, so a domain
 * stored with a port or in mixed case would never match a request.
 */
export function normalizeDomain(host) {
  return String(host ?? "")
    .split(":")[0]
    .trim()
    .toLowerCase();
}

/** Splits the comma-separated <domain> argument into unique, normalised hosts. */
export function normalizeDomains(raw) {
  return [
    ...new Set(
      String(raw ?? "")
        .split(",")
        .map(normalizeDomain)
        .filter(Boolean)
    ),
  ];
}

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
 * Postgres error codes are stable, so the two failures that a fresh deployment
 * actually hits — migrations not applied yet, and a role that may read the
 * registry but not write it — are recognised instead of surfacing as a raw
 * "relation tenants does not exist" from the driver.
 */
function describeFailure(err) {
  if (err?.code === "42P01") {
    return "The tenants table does not exist yet. Apply the migrations first: npm run db:migrate";
  }
  if (err?.code === "42501") {
    return (
      "Permission denied writing the tenants table. Provision with a role that may write " +
      "the registry (the application role may only read it — see 003_roles.sql)."
    );
  }
  if (err?.code === "ECONNREFUSED" || err?.code === "ENOTFOUND") {
    return `Cannot reach Postgres at DATABASE_URL: ${err.message}`;
  }
  return err?.message ?? String(err);
}

function refuse(reason, message) {
  return { ok: false, reason, message };
}

/** The tenant id another tenant already claims one of `domains` for, if any. */
async function findDomainOwner(db, domains, exceptTenantId) {
  if (domains.length === 0) return null;
  // `domains` is a JSONB array, so it has to be expanded before it can be
  // compared with the requested hosts. `t.id <> $2` lets the caller ignore its
  // own row; an id that does not exist never matches a valid one.
  const { rows } = await db.query(
    `SELECT t.id AS tenant_id, owned.domain AS domain
       FROM tenants t
       CROSS JOIN LATERAL jsonb_array_elements_text(t.domains) AS owned(domain)
      WHERE t.id <> $2
        AND lower(owned.domain) = ANY($1::text[])
      LIMIT 1`,
    [domains, exceptTenantId ?? ""]
  );
  return rows[0] ?? null;
}

/**
 * Provisions one tenant.
 *
 * Takes the connection as an argument rather than opening one, so the CLI (a
 * single `pg.Client`) and a test (PGlite) drive exactly the same code. Returns a
 * result object instead of throwing or calling `process.exit`, which keeps the
 * messages assertion-friendly.
 *
 * Validation and the duplicate checks are the SQLite script's, unchanged:
 * ids must match the tenant-id pattern, names and passwords must be non-empty,
 * and a domain owned by another tenant is refused. The insert also relies on the
 * primary key (`ON CONFLICT (id) DO NOTHING`), so a lost race between two
 * operators provisioning the same id fails as "already exists" rather than as a
 * raw constraint violation.
 */
export async function createTenant(db, input) {
  const id = normalizeTenantId(input.id);
  const name = String(input.name ?? "").trim();
  const domains = (input.domains ?? []).map(normalizeDomain).filter(Boolean);
  const adminPassword = input.adminPassword;
  const trainerPassword = input.trainerPassword;

  if (!TENANT_ID_PATTERN.test(id)) {
    return refuse("invalid-id", `Invalid tenant id "${input.id}": use 2-39 chars of a-z, 0-9 or -`);
  }
  if (!name) {
    return refuse("empty-name", "Tenant name must not be empty.");
  }
  if (!adminPassword) {
    return refuse("empty-password", "The admin password must not be empty.");
  }

  const idTaken = await db.query("SELECT 1 FROM tenants WHERE id = $1", [id]);
  if (idTaken.rows.length > 0) {
    return refuse("id-taken", `Tenant id "${id}" already exists.`);
  }

  const domainOwner = await findDomainOwner(db, domains, id);
  if (domainOwner) {
    return refuse(
      "domain-taken",
      `One of [${domains.join(", ")}] is already assigned to another tenant.`
    );
  }

  const inserted = await db.query(
    `INSERT INTO tenants
       (id, name, domains, admin_password_hash, trainer_password_hash, created_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, now())
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
    [
      id,
      name,
      JSON.stringify(domains),
      hashSecret(adminPassword),
      trainerPassword ? hashSecret(trainerPassword) : "",
    ]
  );

  // Empty means the id appeared between the check above and this insert.
  if (inserted.rows.length === 0) {
    return refuse("id-taken", `Tenant id "${id}" already exists.`);
  }

  return { ok: true, id, name, domains, hasTrainerPassword: Boolean(trainerPassword) };
}

/** Parses argv, writes the row, and reports the result. Returns an exit code. */
export async function main(argv = process.argv.slice(2)) {
  const [id, name, domain, adminPassword, trainerPassword] = argv;

  if (!id || !name || !domain || !adminPassword) {
    console.error(USAGE);
    return 1;
  }

  let client;
  try {
    // A one-shot CLI is one connection by definition, so it uses `Client` rather
    // than the app's pool: a pool would exist only to open connections this
    // process never needs, and the app's ceiling of 10
    // (DATABASE_POOL_MAX) bounds a server, not a script that exits.
    client = new pg.Client({
      connectionString: databaseUrl(),
      connectionTimeoutMillis: 10_000,
    });
    await client.connect();

    const result = await createTenant(client, {
      id,
      name,
      domains: normalizeDomains(domain),
      adminPassword,
      trainerPassword,
    });

    if (!result.ok) {
      console.error(result.message);
      return 1;
    }

    console.log(
      `Created tenant "${result.id}" (${result.name}) serving: ${result.domains.join(", ")}`
    );
    console.log(
      result.hasTrainerPassword
        ? "Trainer login is enabled for this tenant."
        : "Trainer login is disabled (no trainer password was provided)."
    );
    console.log(
      "It is live on the next request: the registry is read per request (cached for 10s), " +
        "so no restart is needed."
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
