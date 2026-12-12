import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { createTestDatabase, type TestDatabase } from "./db/postgres/testDatabase";
import { getRepository } from "./db";
import {
  adminSeedPassword,
  createTenant,
  getTenant,
  listTenants,
  resolveTenantId,
  seedDefaultTenant,
  trainerSeedPassword,
} from "./tenants";
import { DEFAULT_TENANT_ID } from "./db/tenant";

/**
 * The tenant registry, against real Postgres.
 *
 * Under SQLite the registry was a second database file and every function was
 * synchronous. It is now a `tenants` table, so `getTenant` / `listTenants` /
 * `createTenant` are async, but `resolveTenantId` deliberately is NOT: it is
 * called on every request (61 call sites) and answers from a cache, so the hot
 * path never waits for a query. That split is what most of this file pins.
 *
 * The isolation cases at the end are the ones that matter most. SQLite isolated
 * tenants with a file per gym; Postgres isolates with a row-level policy, and
 * these assert the guarantee survived the move rather than assuming it did.
 */

let store: TestDatabase;

beforeAll(async () => {
  store = await createTestDatabase();
});

afterAll(async () => {
  await store.close();
});

beforeEach(async () => {
  await store.reset();
  // The cache is module state; a stale map would leak between cases.
  await listTenants();
});

describe("tenant registry", () => {
  it("seeds a default tenant so single-gym deployments keep working", async () => {
    await seedDefaultTenant();
    const tenant = await getTenant(DEFAULT_TENANT_ID);
    expect(tenant).not.toBeNull();
    expect((await listTenants()).some((t) => t.id === DEFAULT_TENANT_ID)).toBe(true);
  });

  it("maps a registered domain to its tenant, ignoring case and port", async () => {
    await seedDefaultTenant();
    expect(
      await createTenant({
        id: "iron",
        name: "Iron Gym",
        domains: ["iron.example.com"],
        adminPassword: "pw-iron-123",
      })
    ).toBe(true);

    // The cache is refreshed on write, but ordering is not guaranteed, so resolve
    // through the public path only after a warm.
    await listTenants();
    expect(resolveTenantId("  IRON.example.com  ")).toBe("iron");
    expect(resolveTenantId("iron.example.com:3000")).toBe("iron");
  });

  it("falls back to the default tenant for unknown, empty or missing hosts", () => {
    for (const host of ["localhost", "10.0.0.1:3000", "someone-elses.test", null, undefined, ""]) {
      expect(resolveTenantId(host)).toBe(DEFAULT_TENANT_ID);
    }
  });

  it("refuses duplicate tenant ids, taken domains and invalid ids", async () => {
    await seedDefaultTenant();
    await createTenant({
      id: "iron",
      name: "Iron Gym",
      domains: ["iron.example.com"],
      adminPassword: "pw-iron-123",
    });

    expect(
      await createTenant({ id: "iron", name: "Dup", domains: ["other.test"], adminPassword: "pw" })
    ).toBe(false);
    expect(
      await createTenant({
        id: "another",
        name: "Clash",
        domains: ["iron.example.com"],
        adminPassword: "pw",
      })
    ).toBe(false);
    expect(await createTenant({ id: "BAD ID", name: "Bad", adminPassword: "pw" })).toBe(false);
    expect(await createTenant({ id: "ok-id", name: "", adminPassword: "pw" })).toBe(false);
    expect(await createTenant({ id: "ok-id", name: "No pw", adminPassword: "" })).toBe(false);
  });
});

describe("default tenant admin seed", () => {
  // Unchanged behaviour, ported verbatim: a production deployment must never get
  // a known admin password because an operator forgot the variable.
  it("requires ADMIN_PASSWORD in production instead of falling back", () => {
    expect(adminSeedPassword("production", undefined)).toBeNull();
    expect(adminSeedPassword("production", undefined, true)).toBe("admin1");
  });

  it("keeps the development fallback", () => {
    expect(adminSeedPassword("development", undefined)).toBe("admin");
  });

  it("uses the demo password only when demo mode is explicit", () => {
    expect(adminSeedPassword("production", "real-password", true)).toBe("real-password");
  });

  it("requires TRAINER_PASSWORD in production unless demo mode is explicit", () => {
    expect(trainerSeedPassword("production", undefined)).toBeNull();
    expect(trainerSeedPassword("development", undefined)).toBe("trainer1");
  });
});

describe("tenant data isolation", () => {
  const second = "isolation-gym";

  beforeEach(async () => {
    await createTenant({
      id: second,
      name: "Isolation Gym",
      adminPassword: "pw-iso-123456",
    });
    await store.seedDemoMember("gym-a");
  });

  it("keeps members separate per tenant", async () => {
    const a = getRepository("gym-a");
    const b = getRepository(second);

    await b.saveMember({
      memberCode: "NX-ISO-1",
      fullName: "Isolation Member",
      email: "iso@example.test",
      pinCode: "4321",
      tierName: "Standard",
      hasAIAccess: false,
      subscriptionStatus: "active",
      expiresAt: "2030-01-01",
    });

    expect((await b.listMembers()).map((m) => m.member_code)).toContain("NX-ISO-1");
    expect((await a.listMembers()).map((m) => m.member_code)).not.toContain("NX-ISO-1");
  });

  it("keeps the gym config separate per tenant", async () => {
    expect(await getRepository(second).updateGymConfig({ gymName: "ISOLATION GYM" })).toBe(true);

    expect((await getRepository(second).getGymConfig()).gymName).toBe("ISOLATION GYM");
    // The other gym keeps its own name rather than inheriting the edit.
    expect((await getRepository("gym-a").getGymConfig()).gymName).not.toBe("ISOLATION GYM");
  });

  it("cannot authenticate one tenant's member against another tenant", async () => {
    // Seeded into gym-a only.
    expect(await getRepository("gym-a").authenticateMember("NX-8492", "1234")).not.toBeNull();
    expect(await getRepository(second).authenticateMember("NX-8492", "1234")).toBeNull();
  });

  it("hides another tenant's row even by exact id", async () => {
    const member = (await getRepository("gym-a").listMembers())[0];
    expect(await getRepository(second).getMemberAccess(member.id)).toBeNull();
  });
});

describe("registry cache", () => {
  it("answers repeated lookups from the cache without a query", async () => {
    await seedDefaultTenant();
    await createTenant({
      id: "cached",
      name: "Cached Gym",
      domains: ["cached.example.test"],
      adminPassword: "pw-cached-123",
    });
    await listTenants();

    // Warm, then resolve many times. If the cache were not in play each of these
    // would be a database round trip — the sync signature makes that impossible
    // to fake, which is the point.
    for (let i = 0; i < 50; i += 1) {
      expect(resolveTenantId("cached.example.test")).toBe("cached");
    }
  });

  it("keeps resolving after the database goes away", async () => {
    // A stale cache is deliberately served rather than failing: serving the last
    // known mapping is better than sending every custom domain to the default
    // gym during a blip.
    await seedDefaultTenant();
    await createTenant({
      id: "resilient",
      name: "Resilient",
      domains: ["resilient.example.test"],
      adminPassword: "pw-resilient-1",
    });
    await listTenants();
    expect(resolveTenantId("resilient.example.test")).toBe("resilient");

    // Destroy the pool so any query would throw; the cached answer must stand.
    const { setTestPool } = await import("./db/postgres/pool");
    setTestPool(null as never);
    try {
      expect(resolveTenantId("resilient.example.test")).toBe("resilient");
    } finally {
      // Restore, or every later case in this file runs without a database.
      await store.reinstallPool();
    }
  });

  it("seeds the default tenant idempotently", async () => {
    // Two processes booting together (PM2 cluster mode, or two pods) must both
    // succeed rather than one losing a unique-constraint race.
    await seedDefaultTenant();
    await seedDefaultTenant();
    const tenants = await listTenants();
    expect(tenants.filter((t) => t.id === DEFAULT_TENANT_ID)).toHaveLength(1);
  });

  it("leaves an existing default tenant untouched", async () => {
    await seedDefaultTenant();
    const before = await getTenant(DEFAULT_TENANT_ID);
    await seedDefaultTenant();
    const after = await getTenant(DEFAULT_TENANT_ID);
    expect(after?.createdAt).toBe(before?.createdAt);
  });
});
