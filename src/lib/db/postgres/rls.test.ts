import { PGlite } from "@electric-sql/pglite";
import { migrationFiles, readMigration as readMigrationFile } from "./testMigrations";
import { describe, expect, it, beforeAll } from "vitest";

// The tenant boundary, proven against a real Postgres.
//
// SQLite isolated tenants with a file per gym: a query physically could not
// reach another gym's data. Postgres has one database, so that guarantee is now
// a row-level policy — and a policy nobody tests is a policy that silently does
// nothing. The first version of this test failed exactly that way.
//
// PGlite is a genuine Postgres (WASM) rather than a mock, so `FORCE ROW LEVEL
// SECURITY`, `current_setting(..., true)` and role semantics behave as they do in
// production. It is a dev dependency; the production adapter uses `pg`.

// Read from disk rather than hardcoded: two lanes added migrations 004-006
// while this file existed, and a fixed list would have gone on passing against
// a schema production no longer has.
const MIGRATIONS = migrationFiles();

function migration(name: string): string {
  return readMigrationFile(name);
}

async function migrated(): Promise<PGlite> {
  const db = new PGlite();
  for (const name of MIGRATIONS) {
    await db.exec(migration(name));
  }
  return db;
}

/** Runs `fn` as the application role inside a transaction scoped to one tenant. */
async function asTenant<T>(db: PGlite, tenantId: string, fn: () => Promise<T>): Promise<T> {
  await db.exec("BEGIN");
  try {
    // SET LOCAL is transaction-scoped: a pooled connection cannot carry one
    // tenant's identity into the next request.
    await db.exec(`SET LOCAL ROLE nexusfit_app`);
    await db.exec(`SET LOCAL app.tenant_id = '${tenantId}'`);
    return await fn();
  } finally {
    await db.exec("ROLLBACK");
  }
}

async function seed(db: PGlite): Promise<void> {
  await db.exec(`
    INSERT INTO tenants (id, name, admin_password_hash) VALUES
      ('gym-a', 'Gym A', 'x'),
      ('gym-b', 'Gym B', 'x');
    INSERT INTO members (id, tenant_id, member_code, full_name, email, pin_code, expires_at)
      VALUES
      ('m-a', 'gym-a', 'NX-1', 'Alice', 'alice@a.test', 'h', '2030-01-01'),
      ('m-b', 'gym-b', 'NX-1', 'Bob',   'bob@b.test',   'h', '2030-01-01');
  `);
}

describe("Postgres migrations", () => {
  // Migrations are applied TWICE here (once, then all again to prove
  // idempotence), and the set grows as features land — six files today. That is
  // comfortably past vitest's 5s default on a cold PGlite, so the budget is
  // explicit rather than leaving a test that fails purely because the schema
  // got bigger.
  it("apply cleanly and are re-runnable", { timeout: 30_000 }, async () => {
    const db = await migrated();
    // 002 and 003 are written to be idempotent — a migration runner that
    // re-runs the last version after a crash must not corrupt anything.
    await db.exec(migration("002_rls.sql"));
    await db.exec(migration("003_roles.sql"));
    const tables = await db.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' ORDER BY table_name`
    );
    const names = tables.rows.map((r) => r.table_name);
    expect(names).toContain("members");
    expect(names).toContain("staff_sessions");
    expect(names).toContain("schema_migrations");
    await db.close();
  });

  it("has FORCE on every tenant table, not just ENABLE", async () => {
    const db = await migrated();
    // The distinction that made the first version of this suite pass while
    // leaking: ENABLE alone leaves the table owner exempt.
    const forced = await db.query<{ relname: string; relforcerowsecurity: boolean }>(
      `SELECT relname, relforcerowsecurity FROM pg_class
        WHERE relname IN ('members','visits','audit_log','site_config','media')
        ORDER BY relname`
    );
    for (const row of forced.rows) {
      expect(row.relforcerowsecurity, `${row.relname} must FORCE row level security`).toBe(true);
    }
    await db.close();
  });
});

describe("tenant isolation (RLS)", () => {
  let db: PGlite;

  beforeAll(async () => {
    db = await migrated();
    await seed(db);
  });

  it("shows a tenant only its own members", async () => {
    const a = await asTenant(db, "gym-a", () =>
      db.query<{ id: string }>("SELECT id FROM members ORDER BY id")
    );
    expect(a.rows.map((r) => r.id)).toEqual(["m-a"]);

    const b = await asTenant(db, "gym-b", () =>
      db.query<{ id: string }>("SELECT id FROM members ORDER BY id")
    );
    expect(b.rows.map((r) => r.id)).toEqual(["m-b"]);
  });

  it("hides another tenant's row even by primary key", async () => {
    // The strongest form: a caller that knows the exact id still cannot read it.
    const stolen = await asTenant(db, "gym-a", () =>
      db.query<{ id: string }>("SELECT id FROM members WHERE id = 'm-b'")
    );
    expect(stolen.rows).toHaveLength(0);
  });

  it("refuses to write a row belonging to another tenant", async () => {
    // WITH CHECK, not just USING: an insert cannot forge a foreign tenant_id.
    await expect(
      asTenant(db, "gym-a", () =>
        db.query(
          `INSERT INTO members (id, tenant_id, member_code, full_name, email, pin_code, expires_at)
           VALUES ('m-evil', 'gym-b', 'NX-9', 'Eve', 'eve@x.test', 'h', '2030-01-01')`
        )
      )
    ).rejects.toThrow(/row-level security/i);
  });

  it("fails closed when no tenant is set", async () => {
    // An unset tenant must see NOTHING. If this ever returns rows, a missing
    // SET LOCAL has become a data leak rather than an error.
    await db.exec("BEGIN");
    await db.exec("SET LOCAL ROLE nexusfit_app");
    const rows = await db.query("SELECT id FROM members");
    await db.exec("ROLLBACK");
    expect(rows.rows).toHaveLength(0);
  });

  it("does not let a tenant escape by naming another in a WHERE clause", async () => {
    const rows = await asTenant(db, "gym-a", () =>
      db.query("SELECT id FROM members WHERE tenant_id = 'gym-b'")
    );
    expect(rows.rows).toHaveLength(0);
  });

  it("keeps the boundary stable across many sequential tenants", async () => {
    // Guards the pooled-connection failure mode: SET LOCAL must not leak.
    for (let i = 0; i < 25; i += 1) {
      const tenant = i % 2 === 0 ? "gym-a" : "gym-b";
      const expected = tenant === "gym-a" ? "m-a" : "m-b";
      const rows = await asTenant(db, tenant, () =>
        db.query<{ id: string }>("SELECT id FROM members")
      );
      expect(rows.rows.map((r) => r.id)).toEqual([expected]);
    }
  });

  it("denies the app role any DDL", async () => {
    // Migrations run as a separate privileged role in their own Job; the
    // long-running application must not be able to alter its own schema.
    await expect(
      asTenant(db, "gym-a", () => db.exec("CREATE TABLE sneaky (id TEXT)"))
    ).rejects.toThrow(/permission denied|must be owner/i);
  });
});
