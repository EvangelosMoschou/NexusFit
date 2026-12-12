import { Pool } from "pg";
import type { PgPool } from "./client";

/**
 * The single Postgres connection pool for the process.
 *
 * One pool, shared by every tenant. Under SQLite each gym had its own database
 * file and therefore its own connection; tenants are now rows distinguished by a
 * row-level policy, so a pool per tenant would multiply connections for no
 * isolation benefit — RLS does the isolating, and `SET LOCAL` scopes it per
 * transaction.
 *
 * ## Why this is synchronous, and why that matters
 *
 * `new Pool(...)` opens no connection: `pg` connects lazily on the first query.
 * That is what lets `getRepository()` stay a plain function rather than becoming
 * async, which would have meant editing 70 call sites across 42 files purely to
 * thread a promise through code whose behaviour does not change.
 *
 * A missing `DATABASE_URL` therefore throws here, at pool construction, rather
 * than at the first query. Both are loud; failing during boot is better than
 * failing during a member's login, and `instrumentation.ts` checks it explicitly
 * so the operator sees the reason in the startup log.
 */

let pool: PgPool | null = null;

/** Reads the DSN, failing with an actionable message rather than a bare throw. */
export function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url || !url.trim()) {
    throw new Error(
      "DATABASE_URL is not set. NexusFit stores its data in Postgres; set DATABASE_URL " +
        "(e.g. postgres://nexusfit_app:...@localhost:5432/nexusfit) — see deploy/.env.production.example."
    );
  }
  return url.trim();
}

/** True when this process is configured to use Postgres. Never throws. */
export function hasDatabaseUrl(): boolean {
  return Boolean(process.env.DATABASE_URL?.trim());
}

/**
 * Returns the shared pool, creating it on first call.
 *
 * `pg` is started with a deliberately small ceiling. A single gym sees a handful
 * of concurrent requests, and on a 4 GB VPS Postgres' default 100 connections
 * would be the largest memory consumer on the box; 10 is generous and bounded.
 * Overridable for a larger host.
 */
export function getPool(): PgPool {
  if (pool) return pool;

  const max = Number(process.env.DATABASE_POOL_MAX ?? 10);
  pool = new Pool({
    connectionString: databaseUrl(),
    max: Number.isFinite(max) && max > 0 ? max : 10,
    idleTimeoutMillis: 30_000,
    // A hung connection would otherwise hold a request open indefinitely. This
    // is a request timeout, not a statement timeout, so a long migration or
    // maintenance query is unaffected.
    connectionTimeoutMillis: 10_000,
  }) as unknown as PgPool;

  return pool;
}

/** Closes the pool. For tests and graceful shutdown; the app never calls it. */
export async function closePool(): Promise<void> {
  const current = pool;
  pool = null;
  if (!current) return;
  const closable = current as unknown as { end?: () => Promise<void> };
  await closable.end?.();
}

/**
 * Replaces the process-wide pool, for tests only.
 *
 * Exported rather than keeping the pool module-private because `getRepository()`
 * is the entry point most tests use, and they need it to reach an in-process
 * Postgres without setting `DATABASE_URL` or running a server. Passing `null`
 * restores the normal path.
 *
 * Production code never calls this; it exists so a test can hand the application
 * a database it controls.
 */
export function setTestPool(testPool: PgPool | null): void {
  pool = testPool;
}
