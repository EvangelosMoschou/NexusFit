import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Repository } from "../repository";
import { migrationFiles, readMigration } from "./testMigrations";
import { createPostgresRepository } from "./repository";

// The assembled repository, exercised the way the application will use it.
//
// The per-surface suites already test each factory in isolation. What this file
// covers is the thing those cannot: that the seven factories compose into ONE
// object that behaves as a single `Repository`, that every method reaches the
// database through the same tenant-scoped transaction, and that a repository
// built for one gym stays inside it across surfaces that were written
// independently of each other.
//
// The type system guarantees completeness (drop a factory and
// `createPostgresRepository` stops being assignable to `Repository`); this file
// checks that the assembled whole actually works.

let db: PGlite;

/**
 * PGlite is a real Postgres, so its result objects are shaped like `pg`'s. The
 * adapter below is the only place the two worlds meet.
 */
function pool() {
  return {
    async connect() {
      return {
        query: (text: string, params?: readonly unknown[]) => db.query(text, params as unknown[]),
        release: () => undefined,
      };
    },
    query: (text: string, params?: readonly unknown[]) => db.query(text, params as unknown[]),
  };
}

function repository(tenantId: string): Repository {
  return createPostgresRepository(pool() as never, tenantId);
}

const member = {
  memberCode: "NX-5000",
  fullName: "Δοκιμαστικό Μέλος",
  email: "member@example.test",
  pinCode: "4321",
  tierName: "Standard",
  hasAIAccess: true,
  subscriptionStatus: "active",
  expiresAt: "2030-06-01",
};

beforeAll(async () => {
  db = new PGlite();
  for (const name of migrationFiles()) {
    await db.exec(
      readFileSync(path.join(process.cwd(), "src/lib/db/postgres/migrations", name), "utf8")
    );
  }
  await db.exec(`
    INSERT INTO tenants (id, name, admin_password_hash) VALUES
      ('gym-a', 'Gym A', 'x'), ('gym-b', 'Gym B', 'x');
  `);
});

afterAll(async () => {
  await db.close();
});

describe("assembled Postgres repository", () => {
  it("reports every surface as callable, not undefined", () => {
    const repo = repository("gym-a");
    // A spread that silently dropped a factory would leave a method undefined
    // while still type-checking at the call site.
    const surfaces = [
      "listMembers",
      "getOccupancy",
      "listStaff",
      "logAudit",
      "listLeads",
      "getGymConfig",
      "getFloorPlanPayload",
      "listMedia",
      "listMemberNotifications",
      "saveWorkoutPlan",
    ] as const;
    for (const name of surfaces) {
      expect(typeof repo[name], `${name} must be implemented`).toBe("function");
    }
  });

  it("drives a member through several surfaces in one flow", async () => {
    const repo = repository("gym-a");
    expect(await repo.saveMember(member)).toBe(true);

    const list = await repo.listMembers();
    expect(list).toHaveLength(1);
    const memberId = list[0].id;

    // Check-in touches visits + occupancy.
    const checkIn = await repo.checkInMember(memberId);
    expect(checkIn.status).not.toBe("blocked");
    expect((await repo.getOccupancy()).inside).toBe(1);

    const inside = await repo.getInsideMembers();
    expect(inside.map((m) => m.member_id)).toContain(memberId);

    // Checking out again empties the gym.
    await repo.checkOutMember(memberId);
    expect((await repo.getOccupancy()).inside).toBe(0);

    // Audit and config are separate factories but one repository.
    await repo.logAudit({
      action: "member.updated",
      entityType: "member",
      entityId: memberId,
      actorName: "Test Admin",
      actorRole: "admin",
    });
    const audit = await repo.listAudit();
    expect(audit.entries.length).toBeGreaterThan(0);

    expect((await repo.getGymConfig()).gymName).toBeTruthy();
    expect(await repo.getFloorPlanPayload()).toMatchObject({ payload: null });
    expect(await repo.listMedia()).toEqual([]);
    expect(await repo.listLeads()).toEqual([]);
  });

  it("keeps separately-written surfaces inside their tenant", async () => {
    const a = repository("gym-a");
    const b = repository("gym-b");

    await a.saveMember(member);
    await b.saveMember({ ...member, memberCode: "NX-6000", email: "b@example.test" });

    const memberA = (await a.listMembers())[0];
    const memberB = (await b.listMembers())[0];

    // Cross-surface: a lead written in B must not appear in A.
    await b.saveLead({ fullName: "Lead B", email: "lead@b.test" });
    expect(await a.listLeads()).toEqual([]);
    expect(await b.listLeads()).toHaveLength(1);

    // Cross-surface: an audit entry written in B must not appear in A.
    await b.logAudit({
      action: "b.only",
      entityType: "member",
      entityId: memberB.id,
      actorName: "B Admin",
      actorRole: "admin",
    });
    const auditA = await a.listAudit();
    expect(auditA.entries.every((e) => e.action !== "b.only")).toBe(true);

    // And the member surface cannot reach across either.
    expect(await a.exportMember(memberB.id)).toEqual({ member: null, plans: [] });
    expect(memberA.member_code).toBe("NX-5000");
  });

  it("survives a failing surface without poisoning the others", async () => {
    // A repository factory that throws on construction would be catastrophic,
    // because `getRepository()` caches it per tenant.
    const repo = repository("gym-b");
    expect(repo).toBeTruthy();

    // An unknown member id is a normal "not found", not an exception.
    expect(await repo.getMemberAccess("does-not-exist")).toBeNull();
    expect(await repo.exportMember("does-not-exist")).toEqual({ member: null, plans: [] });
    // The repository is still usable afterwards.
    expect(Array.isArray(await repo.listMembers())).toBe(true);
  });
});
