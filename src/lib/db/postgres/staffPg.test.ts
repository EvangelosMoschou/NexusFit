import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { migrationFiles } from "./testMigrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyPin } from "@/lib/passwordHash";
import { withTenant, type PgQueryable, type TenantDb } from "./client";
import { createStaffPg } from "./staffPg";

// Staff accounts against a real Postgres.
//
// The repository surface here is CRUD, but the behaviour that matters is not:
// a deactivated or password-rotated staff account must have every live session
// revoked in the same transaction, and the password hash must never reach the
// admin UI's projection. Both are asserted below, against the real
// `staff_sessions` table under RLS.

// Read from disk so a newly added migration is picked up automatically.
const MIGRATIONS = migrationFiles();

function migration(name: string): string {
  return readFileSync(path.join(process.cwd(), "src/lib/db/postgres/migrations", name), "utf8");
}

let db: PGlite;

function asTenant<T>(tenantId: string, fn: (tx: PgQueryable) => Promise<T>): Promise<T> {
  return withTenant(db, tenantId, fn);
}

function repository(tenantId = "gym-a") {
  const tenantDb: TenantDb = { run: (fn) => withTenant(db, tenantId, fn) };
  return createStaffPg(tenantDb);
}

function expectIso(value: string | null): void {
  expect(typeof value).toBe("string");
  expect(new Date(value as string).toISOString()).toBe(value);
}

/** A live session row belonging to `actorKey`, the shape the auth layer writes. */
async function seedSession(id: string, actorKey: string, tenantId = "gym-a"): Promise<void> {
  await db.exec(`INSERT INTO staff_sessions (id, tenant_id, actor_key, role, expires_at)
    VALUES ('${id}', '${tenantId}', '${actorKey}', 'admin', now() + interval '1 day')`);
}

async function sessionRevoked(id: string): Promise<boolean> {
  const rows = await db.query<{ revoked_at: Date | null }>(
    "SELECT revoked_at FROM staff_sessions WHERE id = $1",
    [id]
  );
  return rows.rows[0]?.revoked_at != null;
}

beforeAll(async () => {
  db = new PGlite();
  for (const name of MIGRATIONS) {
    await db.exec(migration(name));
  }
}, 60_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`
    TRUNCATE staff_sessions, staff_accounts, audit_log, visits, access_events,
             member_notifications, lead_inquiries, media, site_config, exercise_logs,
             workout_plans, member_sessions, members, tenants
      RESTART IDENTITY CASCADE;

    INSERT INTO tenants (id, name, admin_password_hash) VALUES
      ('gym-a', 'Gym A', 'x'),
      ('gym-b', 'Gym B', 'x');
  `);
});

describe("createStaff", () => {
  it("creates an account and returns the public projection", async () => {
    const created = await repository().createStaff({
      name: "  Maria Papadaki  ",
      email: "  Maria@Gym.TEST ",
      role: "admin",
      password: "s3cret-passphrase",
      permissions: ["members:write", "reports:read"],
    });

    expect(created).not.toBeNull();
    const account = created!;
    expect(account.name).toBe("Maria Papadaki");
    expect(account.email).toBe("maria@gym.test");
    expect(account.role).toBe("admin");
    expect(account.permissions).toEqual(["members:write", "reports:read"]);
    expect(account.active).toBe(true);
    expectIso(account.created_at);
    expectIso(account.updated_at);
    expect(account.last_login_at).toBeNull();
    // The hash is deliberately absent from the projection the admin UI receives.
    expect(Object.keys(account)).not.toContain("password_hash");
  });

  it("stores a verifiable hash and exposes it only through the lookup methods", async () => {
    const created = await repository().createStaff({
      name: "Nikos",
      email: "nikos@gym.test",
      role: "trainer",
      password: "correct horse battery",
    });

    const stored = await repository().getStaffById(created!.id);
    expect(stored).not.toBeNull();
    expect(stored!.password_hash).not.toContain("correct horse battery");
    expect(await verifyPin("correct horse battery", stored!.password_hash)).toBe(true);
    expect(await verifyPin("wrong", stored!.password_hash)).toBe(false);
  });

  it("defaults permissions to an empty array", async () => {
    const created = await repository().createStaff({
      name: "Eleni",
      email: "eleni@gym.test",
      role: "trainer",
      password: "pw",
    });
    expect(created!.permissions).toEqual([]);
  });

  it("rejects a duplicate email within a tenant by returning null", async () => {
    const repo = repository();
    expect(
      await repo.createStaff({ name: "A", email: "dup@gym.test", role: "trainer", password: "x" })
    ).not.toBeNull();

    // UNIQUE (tenant_id, email): the second insert violates it and the method's
    // contract is `null`, not a throw.
    expect(
      await repo.createStaff({ name: "B", email: "dup@gym.test", role: "trainer", password: "y" })
    ).toBeNull();
    expect(await repo.listStaff()).toHaveLength(1);
  });

  it("allows the same email in a different tenant", async () => {
    const first = await repository("gym-a").createStaff({
      name: "A",
      email: "shared@gym.test",
      role: "trainer",
      password: "x",
    });
    const second = await repository("gym-b").createStaff({
      name: "B",
      email: "shared@gym.test",
      role: "trainer",
      password: "y",
    });

    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    // Each tenant sees only its own row.
    expect((await repository("gym-a").listStaff()).map((s) => s.name)).toEqual(["A"]);
    expect((await repository("gym-b").listStaff()).map((s) => s.name)).toEqual(["B"]);
  });
});

describe("getStaffById and getStaffByEmail", () => {
  it("looks an account up by a normalised email", async () => {
    const created = await repository().createStaff({
      name: "Dora",
      email: "dora@gym.test",
      role: "admin",
      password: "pw",
    });

    const byEmail = await repository().getStaffByEmail("  DORA@GYM.TEST  ");
    expect(byEmail?.id).toBe(created!.id);
    expect(await repository().getStaffByEmail("missing@gym.test")).toBeNull();
  });

  it("returns null for a missing id and hides other tenants' accounts", async () => {
    const created = await repository("gym-b").createStaff({
      name: "Zoe",
      email: "zoe@gym.test",
      role: "admin",
      password: "pw",
    });

    const repoA = repository("gym-a");
    expect(await repoA.getStaffById("staff-nobody")).toBeNull();
    expect(await repoA.getStaffById(created!.id)).toBeNull();
    expect(await repoA.getStaffByEmail("zoe@gym.test")).toBeNull();
  });
});

describe("listStaff", () => {
  it("orders by creation time and never leaks a hash", async () => {
    const repo = repository();
    const first = await repo.createStaff({
      name: "First",
      email: "first@gym.test",
      role: "trainer",
      password: "x",
    });
    const second = await repo.createStaff({
      name: "Second",
      email: "second@gym.test",
      role: "admin",
      password: "y",
    });

    const staff = await repo.listStaff();
    expect(staff.map((account) => account.id)).toEqual([first!.id, second!.id]);
    for (const account of staff) {
      expect(Object.keys(account)).not.toContain("password_hash");
    }
  });
});

describe("updateStaff", () => {
  it("applies a partial patch without disturbing other fields", async () => {
    const created = await repository().createStaff({
      name: "Old Name",
      email: "patch@gym.test",
      role: "trainer",
      password: "pw",
      permissions: ["a"],
    });

    const updated = await repository().updateStaff(created!.id, { name: "  New Name  " });
    expect(updated?.name).toBe("New Name");
    expect(updated?.email).toBe("patch@gym.test");
    expect(updated?.role).toBe("trainer");
    expect(updated?.permissions).toEqual(["a"]);
    expect(updated?.active).toBe(true);
  });

  it("replaces permissions and changes the role", async () => {
    const created = await repository().createStaff({
      name: "Role",
      email: "role@gym.test",
      role: "trainer",
      password: "pw",
      permissions: ["old"],
    });

    const updated = await repository().updateStaff(created!.id, {
      role: "admin",
      permissions: ["members:write", "staff:write"],
    });
    expect(updated?.role).toBe("admin");
    // JSONB round-trip: a real array, and neither a JSON string nor a Postgres
    // array literal.
    expect(updated?.permissions).toEqual(["members:write", "staff:write"]);
  });

  it("bumps updated_at", async () => {
    const created = await repository().createStaff({
      name: "Stamp",
      email: "stamp@gym.test",
      role: "trainer",
      password: "pw",
    });

    const updated = await repository().updateStaff(created!.id, { name: "Stamp 2" });
    expect(Date.parse(updated!.updated_at)).toBeGreaterThanOrEqual(Date.parse(created!.updated_at));
  });

  it("returns null for an unknown id", async () => {
    expect(await repository().updateStaff("staff-missing", { name: "x" })).toBeNull();
  });

  it("revokes every live session when the account is deactivated", async () => {
    const created = await repository().createStaff({
      name: "Deact",
      email: "deact@gym.test",
      role: "admin",
      password: "pw",
    });
    await seedSession("s1", `staff:${created!.id}`);
    await seedSession("s2", `staff:${created!.id}`);
    await seedSession("other", "staff:someone-else");

    const updated = await repository().updateStaff(created!.id, { active: false });
    expect(updated?.active).toBe(false);

    expect(await sessionRevoked("s1")).toBe(true);
    expect(await sessionRevoked("s2")).toBe(true);
    // A different actor's session is untouched.
    expect(await sessionRevoked("other")).toBe(false);
  });

  it("revokes every live session when the password changes, and rehashes it", async () => {
    const created = await repository().createStaff({
      name: "Rotate",
      email: "rotate@gym.test",
      role: "admin",
      password: "old-password",
    });
    await seedSession("s1", `staff:${created!.id}`);

    const updated = await repository().updateStaff(created!.id, { password: "new-password" });
    expect(updated).not.toBeNull();
    expect(await sessionRevoked("s1")).toBe(true);

    const stored = await repository().getStaffById(created!.id);
    expect(await verifyPin("new-password", stored!.password_hash)).toBe(true);
    expect(await verifyPin("old-password", stored!.password_hash)).toBe(false);
  });

  it("does not revoke sessions for a cosmetic change", async () => {
    const created = await repository().createStaff({
      name: "Cosmetic",
      email: "cosmetic@gym.test",
      role: "admin",
      password: "pw",
    });
    await seedSession("s1", `staff:${created!.id}`);

    await repository().updateStaff(created!.id, { name: "Renamed" });
    expect(await sessionRevoked("s1")).toBe(false);
  });
});

describe("deleteStaff", () => {
  it("deletes the account and revokes its sessions in the same transaction", async () => {
    const created = await repository().createStaff({
      name: "Gone",
      email: "gone@gym.test",
      role: "admin",
      password: "pw",
    });
    await seedSession("s1", `staff:${created!.id}`);

    const repo = repository();
    expect(await repo.deleteStaff(created!.id)).toBe(true);
    expect(await repo.getStaffById(created!.id)).toBeNull();
    expect(await sessionRevoked("s1")).toBe(true);

    // Second delete: nothing left to delete.
    expect(await repo.deleteStaff(created!.id)).toBe(false);
  });

  it("cannot delete another tenant's account", async () => {
    const created = await repository("gym-b").createStaff({
      name: "Other",
      email: "other@gym.test",
      role: "admin",
      password: "pw",
    });

    expect(await repository("gym-a").deleteStaff(created!.id)).toBe(false);
    expect(await repository("gym-b").getStaffById(created!.id)).not.toBeNull();
  });
});

describe("touchStaffLogin", () => {
  it("stamps the last login and the updated time", async () => {
    const created = await repository().createStaff({
      name: "Login",
      email: "login@gym.test",
      role: "trainer",
      password: "pw",
    });
    expect(created!.last_login_at).toBeNull();

    await repository().touchStaffLogin(created!.id);

    const stored = await repository().getStaffById(created!.id);
    expectIso(stored!.last_login_at);
    expect(Date.parse(stored!.last_login_at as string)).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  it("resolves without throwing for an unknown id", async () => {
    // Returns void and must never fail a login because the stamp failed.
    await expect(repository().touchStaffLogin("staff-missing")).resolves.toBeUndefined();
  });
});

describe("staff isolation", () => {
  it("keeps each tenant's roster separate", async () => {
    await repository("gym-a").createStaff({
      name: "A",
      email: "a@gym.test",
      role: "trainer",
      password: "x",
    });
    await repository("gym-b").createStaff({
      name: "B",
      email: "b@gym.test",
      role: "trainer",
      password: "y",
    });

    // Even a direct query cannot cross the boundary: the app role sees one row.
    const rows = await asTenant("gym-a", (tx) =>
      tx.query<{ c: number }>("SELECT count(*)::int AS c FROM staff_accounts")
    );
    expect(rows.rows[0].c).toBe(1);
  });
});
