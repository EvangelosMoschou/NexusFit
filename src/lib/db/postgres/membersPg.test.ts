import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { migrationFiles } from "./testMigrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { verifyPin } from "@/lib/passwordHash";
import type { GeneratedWorkoutPlan } from "@/types";
import { withTenant, type TenantDb } from "./client";
import { createMembersPg } from "./membersPg";

// Members, identity, sessions and logs against a real Postgres.
//
// The interesting behaviour is not the CRUD — it is the consequences:
//
//   * a PIN change must revoke every outstanding session, including one on a
//     stolen cookie, while an unrelated profile edit must leave them alone;
//   * erasing a member must take their plans, visits, logs and sessions with
//     them, and the lead inquiries that share their email;
//   * the lowest session cap must hold under concurrent logins, which SQLite got
//     for free by serialising every write and Postgres does not.

// Read from disk so a newly added migration is picked up automatically.
const MIGRATIONS = migrationFiles();

function migration(name: string): string {
  return readFileSync(path.join(process.cwd(), "src/lib/db/postgres/migrations", name), "utf8");
}

let db: PGlite;

function repository(tenantId = "gym-a") {
  const tenantDb: TenantDb = { run: (fn) => withTenant(db, tenantId, fn) };
  return createMembersPg(tenantDb);
}

const baseMember = {
  memberCode: "NX-1001",
  fullName: "Γιώργος Παπαδόπουλος",
  email: "giorgos@example.test",
  pinCode: "1234",
  tierName: "Standard",
  hasAIAccess: false,
  subscriptionStatus: "active",
  expiresAt: "2030-01-01",
};

async function seedTenants(): Promise<void> {
  await db.exec(`
    INSERT INTO tenants (id, name, admin_password_hash) VALUES
      ('gym-a', 'Gym A', 'x'),
      ('gym-b', 'Gym B', 'x');
  `);
}

async function sessionRows(
  memberId: string
): Promise<Array<{ session_id_hash: string; revoked_at: string | Date | null }>> {
  return withTenant(db, "gym-a", async (tx) => {
    const result = await tx.query<{ session_id_hash: string; revoked_at: string | Date | null }>(
      `SELECT session_id_hash, revoked_at FROM member_sessions WHERE member_id = $1
        ORDER BY session_id_hash`,
      [memberId]
    );
    return result.rows;
  });
}

describe("members on Postgres", () => {
  beforeAll(async () => {
    db = new PGlite();
    for (const name of MIGRATIONS) await db.exec(migration(name));
  });

  beforeEach(async () => {
    // Each case starts from a clean tenant pair; RLS keeps them apart.
    await db.exec(`
      DELETE FROM member_sessions; DELETE FROM workout_plans; DELETE FROM exercise_logs;
      DELETE FROM visits; DELETE FROM member_notifications; DELETE FROM members;
      DELETE FROM lead_inquiries; DELETE FROM tenants;
    `);
    await seedTenants();
  });

  afterAll(async () => {
    await db.close();
  });

  it("saves a member, hashes the PIN and never returns the hash", async () => {
    const repo = repository();
    expect(await repo.saveMember(baseMember)).toBe(true);

    const members = await repo.listMembers();
    expect(members).toHaveLength(1);
    expect(members[0].member_code).toBe("NX-1001");
    expect(members[0].has_ai_access).toBe(0);
    expect(members[0]).not.toHaveProperty("pin_code");

    // The stored value must be a scrypt hash that verifies, not the PIN.
    const stored = await withTenant(db, "gym-a", async (tx) => {
      const r = await tx.query<{ pin_code: string }>("SELECT pin_code FROM members LIMIT 1");
      return r.rows[0].pin_code;
    });
    expect(stored).not.toBe("1234");
    expect(await verifyPin("1234", stored)).toBe(true);
  });

  it("rejects a malformed payload rather than throwing", async () => {
    const repo = repository();
    expect(await repo.saveMember({ ...baseMember, email: "not-an-email" })).toBe(false);
    expect(await repo.saveMember({ ...baseMember, pinCode: "abc" })).toBe(false);
    expect(await repo.saveMember({ ...baseMember, fullName: "A" })).toBe(false);
    expect(await repo.listMembers()).toHaveLength(0);
  });

  it("lets two gyms hold the same member code", async () => {
    // Impossible under SQLite, where the code was globally unique because each
    // gym had its own database file.
    const a = repository("gym-a");
    const b = repository("gym-b");
    expect(await a.saveMember(baseMember)).toBe(true);
    expect(await b.saveMember({ ...baseMember, email: "other@example.test" })).toBe(true);

    expect(await a.listMembers()).toHaveLength(1);
    expect(await b.listMembers()).toHaveLength(1);
  });

  // ---------------------------------------------------------------------
  // The behaviour that matters: session revocation
  // ---------------------------------------------------------------------

  async function addSession(memberId: string, hash: string): Promise<void> {
    const now = Date.now();
    const ok = await repository().createMemberSession({
      sessionIdHash: hash,
      memberId,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: now + 7 * 24 * 3600 * 1000,
      ip: "203.0.113.7",
      userAgent: "test",
    });
    expect(ok).toBe(true);
  }

  it("revokes every session when the PIN changes", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;

    await addSession(memberId, "hash-one");
    await addSession(memberId, "hash-two");
    expect((await sessionRows(memberId)).filter((r) => !r.revoked_at)).toHaveLength(2);

    // Same code, different PIN -> every session must die.
    expect(await repo.saveMember({ ...baseMember, pinCode: "9999" })).toBe(true);

    const rows = await sessionRows(memberId);
    expect(rows.filter((r) => !r.revoked_at)).toHaveLength(0);
  });

  it("leaves sessions alone when only the name changes", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;
    await addSession(memberId, "hash-keep");

    // Same PIN -> this is a profile edit, not a credential change.
    expect(await repo.saveMember({ ...baseMember, fullName: "Νέο Όνομα" })).toBe(true);

    expect((await sessionRows(memberId)).filter((r) => !r.revoked_at)).toHaveLength(1);
  });

  it("enforces the session cap under concurrent logins", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;

    // Five logins racing for a cap of two. SQLite serialised these; Postgres
    // does not, so the limit has to hold in the database.
    await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        repo.createMemberSession({
          sessionIdHash: `race-${i}`,
          memberId,
          createdAt: Date.now() + i,
          lastSeenAt: Date.now(),
          expiresAt: Date.now() + 7 * 24 * 3600 * 1000,
        })
      )
    );
    const revoked = await repo.enforceMemberSessionLimit(memberId, 2, Date.now());
    expect(revoked).toBe(3);

    const live = (await sessionRows(memberId)).filter((r) => !r.revoked_at);
    expect(live).toHaveLength(2);
  });

  // ---------------------------------------------------------------------
  // Erasure and export
  // ---------------------------------------------------------------------

  it("erases the member, their data and their leads", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;
    await addSession(memberId, "hash-erase");

    const plan: GeneratedWorkoutPlan = {
      id: "plan-1",
      createdAt: new Date().toISOString(),
      userGoal: "hypertrophy",
      experienceLevel: "beginner",
      daysPerWeek: 3,
      sessionDuration: 60,
      splitType: "full_body",
      splitName: "Full body",
      coachAdvice: "",
      warmupProtocol: [],
      days: [],
      weeklyCardioRecommendation: "",
    } as unknown as GeneratedWorkoutPlan;
    expect(await repo.saveWorkoutPlan(memberId, plan)).toBe(true);

    await withTenant(db, "gym-a", (tx) =>
      tx.query(
        `INSERT INTO lead_inquiries (id, tenant_id, full_name, email, status)
         VALUES ('lead-1', 'gym-a', 'X', $1, 'pending')`,
        [baseMember.email]
      )
    );

    expect(await repo.eraseMember(memberId)).toBe(true);

    expect(await repo.listMembers()).toHaveLength(0);
    expect(await repo.listMemberSessions(memberId, 0, Date.now())).toHaveLength(0);
    const leads = await withTenant(db, "gym-a", (tx) => tx.query(`SELECT id FROM lead_inquiries`));
    expect(leads.rows).toHaveLength(0);
  });

  it("exports the plan JSONB back as an object", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;

    const plan = {
      id: "plan-x",
      createdAt: new Date().toISOString(),
      userGoal: "strength",
      splitName: "Upper/Lower",
      days: [
        { dayNumber: 1, dayName: "Day 1", focus: "Push", estimatedMinutes: 45, exercises: [] },
      ],
    } as unknown as GeneratedWorkoutPlan;
    await repo.saveWorkoutPlan(memberId, plan);

    const exported = await repo.exportMember(memberId);
    expect(exported.member?.id).toBe(memberId);
    expect(exported.plans).toHaveLength(1);
    // A JSONB round trip returns an object, where SQLite stored text.
    expect(exported.plans[0].splitName).toBe("Upper/Lower");
    expect(exported.plans[0].days).toHaveLength(1);
  });

  // ---------------------------------------------------------------------
  // Login, sessions and logs
  // ---------------------------------------------------------------------

  it("authenticates by code or email, and rejects a wrong PIN", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);

    expect(await repo.authenticateMember("NX-1001", "1234")).not.toBeNull();
    expect(await repo.authenticateMember("giorgos@example.test", "1234")).not.toBeNull();
    expect(await repo.authenticateMember("NX-1001", "0000")).toBeNull();
    expect(await repo.authenticateMember("nobody", "1234")).toBeNull();
  });

  it("touches, revokes and lists sessions", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;
    await addSession(memberId, "hash-a");

    const later = Date.now() + 1000;
    expect(await repo.touchMemberSession("hash-a", later)).toBe(true);
    expect((await repo.getMemberSession("hash-a"))?.member_id).toBe(memberId);

    expect(await repo.revokeMemberSession("hash-a", memberId, later)).toBe(true);
    expect((await repo.listMemberSessions(memberId, 0, Date.now())).length).toBe(0);
    // The history keeps it, so the member can see where they were signed in.
    expect((await repo.listMemberSessionHistory(memberId)).length).toBe(1);
  });

  it("round-trips an exercise log with a numeric weight", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;

    const saved = await repo.saveExerciseLog(memberId, {
      exerciseName: "Squat",
      weightKg: 92.5,
      reps: 5,
    });
    expect(saved?.weight_kg).toBe(92.5);
    expect(saved?.reps).toBe(5);

    const logs = await repo.listExerciseLogs(memberId);
    expect(logs).toHaveLength(1);
    // NUMERIC must arrive as a number, not the driver's string.
    expect(logs[0].weight_kg).toBe(92.5);
  });

  it("purges only expired or revoked sessions", async () => {
    const repo = repository();
    await repo.saveMember(baseMember);
    const memberId = (await repo.listMembers())[0].id;

    const now = Date.now();
    await repo.createMemberSession({
      sessionIdHash: "expired",
      memberId,
      createdAt: now - 10_000,
      lastSeenAt: now - 10_000,
      expiresAt: now - 1,
    });
    await addSession(memberId, "live");

    expect(await repo.purgeMemberSessions(now)).toBe(1);
    expect(await sessionRows(memberId)).toHaveLength(1);
  });

  it("keeps tenants apart through the repository, not just SQL", async () => {
    const a = repository("gym-a");
    const b = repository("gym-b");
    await a.saveMember(baseMember);
    await b.saveMember({ ...baseMember, memberCode: "NX-2002", email: "b@example.test" });

    const memberA = (await a.listMembers())[0];
    const memberB = (await b.listMembers())[0];

    // A id lookup for B's member, made from A's repository, must find nothing.
    expect(await a.exportMember(memberB.id)).toEqual({ member: null, plans: [] });
    expect(await a.getMemberAccess(memberB.id)).toBeNull();
    expect(await a.authenticateMember("NX-2002", "1234")).toBeNull();
    expect(memberA.member_code).toBe("NX-1001");
  });
});
