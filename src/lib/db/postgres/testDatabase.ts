import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { resetRepositoryCache } from "@/lib/db";
import { setTestPool } from "@/lib/db/postgres/pool";
import { migrationFiles, readMigration } from "@/lib/db/postgres/testMigrations";

/**
 * A throwaway Postgres database for tests that exercise the application through
 * `getRepository()` rather than through a specific factory.
 *
 * The tests this replaces used to set `SQLITE_DATA_DIR` to a temp directory and
 * let the app create its own file. Postgres cannot be spun up that cheaply, but
 * PGlite can: a real Postgres in WASM, created per file, migrated, then closed.
 *
 * Two details make it work:
 *
 *  - `setTestPool` swaps the process-wide pool for this database, so
 *    `getRepository()` — which the routes and lib helpers call — reaches it
 *    without any test needing to know about Postgres.
 *  - `resetRepositoryCache()` drops the per-tenant repository instances. They are
 *    cached by tenant id, so without this a second test file would inherit a
 *    repository bound to the previous, closed database.
 */
export interface TestDatabase {
  db: PGlite;
  /** Truncates every tenant table and reseeds the two gyms below. */
  reset(): Promise<void>;
  /**
   * Seeds the demo member the SQLite build created on first boot.
   *
   * Under SQLite a fresh data directory arrived pre-populated (`NX-8492`, PIN
   * `1234` — automatic in development, opt-in in production). Tests leaned on
   * that implicitly: they set `SQLITE_DATA_DIR` and simply logged in.
   *
   * Postgres has no implicit seeding, deliberately, because a database with known
   * credentials must never appear on its own. So tests ask. The PIN is hashed
   * through the real path, so `authenticateMember` performs a genuine
   * verification rather than a bypass.
   */
  seedDemoMember(tenantId?: string): Promise<{ id: string; memberCode: string }>;
  /**
   * Re-points the process pool at this database.
   *
   * A test that deliberately nulls the pool (to prove the tenant cache serves a
   * stale answer during an outage) must put it back, or every later case in the
   * file runs with no database at all.
   */
  reinstallPool(): Promise<void>;
  close(): Promise<void>;
}

/** The two gyms every repository-level test can rely on. */
export const TENANT_IDS = ["gym-a", "gym-b"] as const;

export async function createTestDatabase(): Promise<TestDatabase> {
  const db = new PGlite();
  for (const name of migrationFiles()) {
    await db.exec(readMigration(name));
  }

  const close = async (): Promise<void> => {
    setTestPool(null);
    resetRepositoryCache();
    await db.close();
  };

  const reset = async (): Promise<void> => {
    // ORDER matters only for readability: every table is truncated, and RLS does
    // not apply to TRUNCATE issued by the owner role, which is what we connect as.
    await db.exec(`
      TRUNCATE
        member_notifications, member_sessions, staff_sessions, exercise_logs,
        workout_plans, visits, audit_log, access_events, media, lead_inquiries,
        staff_accounts, site_config, floor_plan, members, tenants
      RESTART IDENTITY CASCADE;
      INSERT INTO tenants (id, name, domains, admin_password_hash) VALUES
        ('gym-a', 'Gym A', '[]'::jsonb, 'x'),
        ('gym-b', 'Gym B', '[]'::jsonb, 'x');
    `);
    resetRepositoryCache();
  };

  await reset();

  // `getRepository()` calls `getPool()`; point it at this database for the whole
  // file. PGlite's query shape satisfies what the repository needs.
  const reinstallPool = async (): Promise<void> => {
    setTestPool({
      query: (text: string, params?: readonly unknown[]) =>
        db.query(text, params as unknown[]) as Promise<never>,
      // `transaction` MUST be forwarded. `withTenant()` detects a driver that
      // offers one and uses it for per-callback exclusivity; without it every
      // unit of work falls back to explicit BEGIN/COMMIT on one shared
      // connection, so two concurrent repository calls can interleave their
      // BEGINs into a single transaction. That would let a concurrency test pass
      // for the wrong reason — the exact class of false green this suite is
      // supposed to prevent.
      transaction: (fn: (tx: unknown) => Promise<unknown>) =>
        (db as unknown as { transaction: (f: unknown) => Promise<unknown> }).transaction(fn),
      connect: async () => ({
        query: (text: string, params?: readonly unknown[]) =>
          db.query(text, params as unknown[]) as Promise<never>,
        transaction: (fn: (tx: unknown) => Promise<unknown>) =>
          (db as unknown as { transaction: (f: unknown) => Promise<unknown> }).transaction(fn),
        release: () => undefined,
      }),
    } as never);
    resetRepositoryCache();
  };

  await reinstallPool();

  const seedDemoMember = async (
    tenantId = "gym-a"
  ): Promise<{ id: string; memberCode: string }> => {
    const { hashPin } = await import("@/lib/passwordHash");
    const id = `mem-demo-${tenantId}`;
    const memberCode = "NX-8492";
    await db.query(
      `INSERT INTO members
         (id, tenant_id, member_code, full_name, email, pin_code, tier_name,
          has_ai_access, subscription_status, expires_at, created_at)
       VALUES ($1, $2, $3, 'Demo Member', 'demo@example.test', $4, 'Standard',
               true, 'active', '2030-01-01', now())
       ON CONFLICT DO NOTHING`,
      [id, tenantId, memberCode, await hashPin("1234")]
    );
    return { id, memberCode };
  };

  return { db, reset, seedDemoMember, reinstallPool, close };
}
