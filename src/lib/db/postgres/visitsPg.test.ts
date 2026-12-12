import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { migrationFiles } from "./testMigrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { withTenant, type PgQueryable, type TenantDb } from "./client";
import { createVisitsPg } from "./visitsPg";

// Visits, occupancy and access events against a real Postgres.
//
// PGlite is genuine Postgres compiled to WASM, not a mock: the partial unique
// index, the RLS policies, the interval arithmetic and the TIMESTAMPTZ comparison
// semantics all behave exactly as they do in production. That matters here more
// than anywhere else in the suite, because the two things this file exists to
// prove - "exactly one open visit under concurrency" and "windows close at their
// real boundary" - are precisely the things a mock would agree with whatever the
// implementation happened to do.
//
// The harness runs as `nexusfit_app` inside a transaction that begins with
// `SET LOCAL ROLE` + `set_config('app.tenant_id', ...)`. Without the non-superuser
// role, RLS is bypassed silently and every isolation assertion below would pass
// for the wrong reason.

// Read from disk so a newly added migration is picked up automatically.
const MIGRATIONS = migrationFiles();

function migration(name: string): string {
  return readFileSync(path.join(process.cwd(), "src/lib/db/postgres/migrations", name), "utf8");
}

async function migrated(): Promise<PGlite> {
  const pg = new PGlite();
  for (const name of MIGRATIONS) {
    await pg.exec(migration(name));
  }
  return pg;
}

let db: PGlite;

/** Runs `fn` as the application role inside a transaction scoped to one tenant. */
function asTenant<T>(tenantId: string, fn: (tx: PgQueryable) => Promise<T>): Promise<T> {
  return withTenant(db, tenantId, fn);
}

/** A repository bound to one tenant, in the shape production wiring will use. */
function repository(tenantId = "gym-a") {
  const tenantDb: TenantDb = { run: (fn) => withTenant(db, tenantId, fn) };
  return createVisitsPg(tenantDb);
}

/** Seeding runs as the superuser: RLS applies to the application role, not the harness. */
async function seedVisits(rows: string): Promise<void> {
  await db.exec(`INSERT INTO visits (id, tenant_id, member_id, check_in_at, check_out_at, last_activity_at)
    VALUES ${rows}`);
}

/** An ISO-8601 UTC string, as the interface promises. */
function expectIso(value: string | null): void {
  expect(typeof value).toBe("string");
  // Round-tripping proves the exact canonical shape: a `Date` stringified with
  // String() ("Thu Nov 26 2026 ...") would fail this.
  expect(new Date(value as string).toISOString()).toBe(value);
}

async function openVisitCount(memberId: string, tenantId = "gym-a"): Promise<number> {
  const result = await asTenant(tenantId, (tx) =>
    tx.query<{ c: number }>(
      "SELECT count(*)::int AS c FROM visits WHERE member_id = $1 AND check_out_at IS NULL",
      [memberId]
    )
  );
  return result.rows[0]?.c ?? 0;
}

beforeAll(async () => {
  db = await migrated();
}, 60_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`
    TRUNCATE visits, access_events, audit_log, staff_sessions, staff_accounts,
             member_notifications, lead_inquiries, media, site_config, exercise_logs,
             workout_plans, member_sessions, members, tenants
      RESTART IDENTITY CASCADE;

    INSERT INTO tenants (id, name, admin_password_hash) VALUES
      ('gym-a', 'Gym A', 'x'),
      ('gym-b', 'Gym B', 'x');

    INSERT INTO members (id, tenant_id, member_code, full_name, email, pin_code, expires_at) VALUES
      ('m-a', 'gym-a', 'NX-1', 'Alice', 'alice@a.test', 'h', '2030-01-01'),
      ('m-b', 'gym-a', 'NX-2', 'Bob',   'bob@a.test',   'h', '2030-01-01'),
      ('m-c', 'gym-a', 'NX-3', 'Cara',  'cara@a.test',  'h', '2030-01-01'),
      ('m-z', 'gym-b', 'NX-1', 'Zoe',   'zoe@b.test',   'h', '2030-01-01');
  `);
});

// ---------------------------------------------------------------------------
// Occupancy
// ---------------------------------------------------------------------------

describe("getOccupancy", () => {
  it("counts only open, fresh, recently active visits", async () => {
    await seedVisits(`
      ('v-open',  'gym-a', 'm-a', now() - interval '1 hour',  NULL, now() - interval '10 minutes'),
      ('v-stale', 'gym-a', 'm-b', now() - interval '9 hours', NULL, now() - interval '9 hours'),
      ('v-idle',  'gym-a', 'm-c', now() - interval '2 hours', NULL, now() - interval '2 hours'),
      ('v-done',  'gym-a', 'm-a', now() - interval '3 hours', now() - interval '2 hours',
                                  now() - interval '2 hours')
    `);

    // Default config: capacity 80, idle timeout 60 minutes. The 2-hour-old
    // activity is past the idle window, so that visit is not "inside" even though
    // it was never checked out.
    const occupancy = await repository().getOccupancy();
    expect(occupancy).toEqual({ inside: 1, capacity: 80 });
  });

  it("uses the saved capacity and idle window", async () => {
    await db.exec(`INSERT INTO site_config (tenant_id, key, value)
      VALUES ('gym-a', 'gym_config', '{"capacity": 120, "idleCheckoutMinutes": 180}'::jsonb)`);
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '2 hours', NULL, now() - interval '2 hours')
    `);

    // 2 hours idle is inside a 180-minute window, and the capacity comes from the
    // row rather than the default.
    const occupancy = await repository().getOccupancy();
    expect(occupancy).toEqual({ inside: 1, capacity: 120 });
  });

  it("treats a zero idle timeout as disabled rather than as an instant timeout", async () => {
    await db.exec(`INSERT INTO site_config (tenant_id, key, value)
      VALUES ('gym-a', 'gym_config', '{"capacity": 10, "idleCheckoutMinutes": 0}'::jsonb)`);
    await seedVisits(`
      ('v-old', 'gym-a', 'm-a', now() - interval '5 hours', NULL, now() - interval '5 hours')
    `);

    const occupancy = await repository().getOccupancy();
    expect(occupancy.inside).toBe(1);
  });

  it("counts nothing for a tenant with no visits", async () => {
    await seedVisits(`
      ('v-a', 'gym-a', 'm-a', now() - interval '1 hour', NULL, now() - interval '1 hour')
    `);
    expect(await repository("gym-b").getOccupancy()).toEqual({ inside: 0, capacity: 80 });
  });
});

describe("getInsideMembers", () => {
  it("lists the members inside, oldest check-in first, with their codes and names", async () => {
    await seedVisits(`
      ('v-new', 'gym-a', 'm-b', now() - interval '10 minutes', NULL, now() - interval '5 minutes'),
      ('v-old', 'gym-a', 'm-a', now() - interval '2 hours',    NULL, now() - interval '5 minutes')
    `);

    const inside = await repository().getInsideMembers();
    expect(inside.map((row) => row.member_id)).toEqual(["m-a", "m-b"]);
    expect(inside[0]).toMatchObject({ member_code: "NX-1", full_name: "Alice" });
    expectIso(inside[0].checked_in_at);
  });

  it("excludes stale and idle open visits", async () => {
    await seedVisits(`
      ('v-stale', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours'),
      ('v-idle',  'gym-a', 'm-b', now() - interval '2 hours', NULL, now() - interval '2 hours'),
      ('v-in',    'gym-a', 'm-c', now() - interval '1 hour',  NULL, now() - interval '1 minute')
    `);

    const inside = await repository().getInsideMembers();
    expect(inside.map((row) => row.member_id)).toEqual(["m-c"]);
  });
});

describe("getMemberVisitStatus", () => {
  it("reports inside with the check-in instant", async () => {
    await seedVisits(`
      ('v-open', 'gym-a', 'm-a', now() - interval '30 minutes', NULL, now() - interval '5 minutes')
    `);

    const status = await repository().getMemberVisitStatus("m-a");
    expect(status.inside).toBe(true);
    expectIso(status.since);
  });

  it("reports not inside once the visit is stale", async () => {
    await seedVisits(`
      ('v-stale', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours')
    `);
    expect(await repository().getMemberVisitStatus("m-a")).toEqual({
      inside: false,
      since: null,
    });
  });

  it("reports not inside once the visit is idle", async () => {
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '3 hours', NULL, now() - interval '90 minutes')
    `);
    expect((await repository().getMemberVisitStatus("m-a")).inside).toBe(false);
  });
});

describe("getMemberVisitCount and getMemberVisits", () => {
  it("counts only visits inside the window", async () => {
    await seedVisits(`
      ('v-1',  'gym-a', 'm-a', now() - interval '1 day',  now() - interval '1 day',  now() - interval '1 day'),
      ('v-2',  'gym-a', 'm-a', now() - interval '5 days', now() - interval '5 days', now() - interval '5 days'),
      ('v-40', 'gym-a', 'm-a', now() - interval '40 days', now() - interval '40 days', now() - interval '40 days')
    `);

    expect(await repository().getMemberVisitCount("m-a", 30)).toBe(2);
    expect(await repository().getMemberVisitCount("m-a", 60)).toBe(3);
    // The interface's default is 30 days.
    expect(await repository().getMemberVisitCount("m-a")).toBe(2);
  });

  it("returns visits newest first and honours the limit", async () => {
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days'),
      ('v-2', 'gym-a', 'm-a', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days'),
      ('v-3', 'gym-a', 'm-a', now() - interval '1 day',  now() - interval '1 day',  now() - interval '1 day')
    `);

    const visits = await repository().getMemberVisits("m-a", 2);
    expect(visits.map((visit) => visit.id)).toEqual(["v-3", "v-2"]);
    expectIso(visits[0].checked_in_at);
    expect(visits.every((visit) => visit.member_id === "m-a")).toBe(true);
  });

  it("does not leak another tenant's visits", async () => {
    await seedVisits(`
      ('v-b', 'gym-b', 'm-z', now() - interval '1 hour', NULL, now() - interval '1 hour')
    `);
    expect(await repository().getMemberVisits("m-z")).toEqual([]);
    expect(await repository().getMemberVisitCount("m-z", 30)).toBe(0);
  });
});

describe("getRecentVisits and getVisitIntervalsSince", () => {
  it("joins the member and orders newest first", async () => {
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '2 hours', now() - interval '1 hour', now() - interval '1 hour'),
      ('v-2', 'gym-a', 'm-b', now() - interval '1 hour',  NULL,                       now() - interval '10 minutes')
    `);

    const recent = await repository().getRecentVisits(10);
    expect(recent.map((visit) => visit.id)).toEqual(["v-2", "v-1"]);
    expect(recent[0]).toMatchObject({ member_code: "NX-2", full_name: "Bob" });
    expect(recent[0].checked_out_at).toBeNull();
    expectIso(recent[1].checked_out_at);
  });

  it("filters intervals by their lower bound and keeps an open visit open", async () => {
    await seedVisits(`
      ('v-old', 'gym-a', 'm-a', now() - interval '10 hours', now() - interval '9 hours', now() - interval '9 hours'),
      ('v-new', 'gym-a', 'm-b', now() - interval '1 hour',   NULL,                       now() - interval '10 minutes')
    `);

    const since = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    const intervals = await repository().getVisitIntervalsSince(since);
    expect(intervals).toHaveLength(1);
    expect(intervals[0].checked_out_at).toBeNull();
    expectIso(intervals[0].checked_in_at);
  });
});

describe("getLastCheckoutAt", () => {
  it("returns the most recent check-out", async () => {
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '5 hours', now() - interval '4 hours', now() - interval '4 hours'),
      ('v-2', 'gym-a', 'm-a', now() - interval '3 hours', now() - interval '2 hours', now() - interval '2 hours')
    `);

    const last = await repository().getLastCheckoutAt("m-a");
    expectIso(last);
    const expected = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    // Two hours ago in milliseconds; the tolerance only absorbs the few
    // microseconds between the statement's now() and this assertion.
    expect(Math.abs(Date.parse(last as string) - Date.parse(expected))).toBeLessThan(5_000);
  });

  it("is null when the member has never checked out", async () => {
    expect(await repository().getLastCheckoutAt("m-a")).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Re-entry cooldown - a pure boundary test of the interval arithmetic
// ---------------------------------------------------------------------------

describe("getReentryCooldownSeconds", () => {
  async function withCooldown(minutes: number): Promise<void> {
    await db.exec(`INSERT INTO site_config (tenant_id, key, value)
      VALUES ('gym-a', 'gym_config', '{"reentryCooldownMinutes": ${minutes}}'::jsonb)`);
  }

  it("reports the full window immediately after a check-out", async () => {
    await withCooldown(60);
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '2 hours', now(), now())
    `);

    // Exactly 3600 remaining, minus the microseconds elapsed since the insert;
    // ceil() of that is still exactly 3600, which is what makes the boundary
    // assertion stable rather than flaky.
    expect(await repository().getReentryCooldownSeconds("m-a")).toBe(3600);
  });

  it("counts down and reaches zero exactly at the window", async () => {
    await withCooldown(60);
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '3 hours', now() - interval '59 minutes', now()),
      ('v-2', 'gym-a', 'm-b', now() - interval '3 hours', now() - interval '60 minutes', now()),
      ('v-3', 'gym-a', 'm-c', now() - interval '3 hours', now() - interval '61 minutes', now())
    `);

    const repo = repository();
    expect(await repo.getReentryCooldownSeconds("m-a")).toBe(60);
    expect(await repo.getReentryCooldownSeconds("m-b")).toBe(0);
    expect(await repo.getReentryCooldownSeconds("m-c")).toBe(0);
  });

  it("is zero when the member has never checked out", async () => {
    await withCooldown(60);
    expect(await repository().getReentryCooldownSeconds("m-a")).toBe(0);
  });

  it("is zero when the feature is disabled", async () => {
    // Default `reentryCooldownMinutes` is 0, i.e. no cooldown.
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '2 hours', now(), now())
    `);
    expect(await repository().getReentryCooldownSeconds("m-a")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Check-in / check-out
// ---------------------------------------------------------------------------

/** A TenantDb whose client intercepts the visit INSERT, to inject a competing writer. */
function racingTenantDb(
  tenantId: string,
  onBeforeInsert: (tx: PgQueryable) => Promise<void>
): TenantDb {
  let fired = false;
  return {
    run: (fn) =>
      withTenant(db, tenantId, async (tx) => {
        const wrapped: PgQueryable = {
          query: async (text, params) => {
            if (!fired && /INSERT INTO visits/i.test(text)) {
              fired = true;
              // The exact interleaving that matters: another transaction's open
              // visit exists at the moment of this INSERT, but did not exist when
              // this transaction read for one.
              await onBeforeInsert(tx);
            }
            return tx.query(text, params);
          },
        };
        return fn(wrapped);
      }),
  };
}

describe("checkInMember", () => {
  it("checks a member in and reports ISO timestamps", async () => {
    const result = await repository().checkInMember("m-a");

    expect(result.status).toBe("in");
    expect(result.visit).toBeDefined();
    const visit = result.visit!;
    expect(visit.member_id).toBe("m-a");
    expect(visit.checked_out_at).toBeNull();
    expectIso(visit.checked_in_at);
    expectIso(visit.last_activity_at);
    // `visits` has no created_at column; it is reported as the check-in instant,
    // which is what the SQLite insert wrote.
    expect(visit.created_at).toBe(visit.checked_in_at);
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("is idempotent: the second check-in answers already_in", async () => {
    const first = await repository().checkInMember("m-a");
    const second = await repository().checkInMember("m-a");

    expect(first.status).toBe("in");
    expect(second.status).toBe("already_in");
    expect(second.visit?.id).toBe(first.visit?.id);
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("answers unknown for a member that does not exist", async () => {
    expect(await repository().checkInMember("nobody")).toEqual({ status: "unknown" });
    expect(await openVisitCount("nobody")).toBe(0);
  });

  it("answers unknown for another tenant's member", async () => {
    // RLS makes the row invisible, so this is indistinguishable from a bad id -
    // which is the correct answer: the caller cannot learn that m-z exists.
    const result = await repository("gym-a").checkInMember("m-z");
    expect(result.status).toBe("unknown");
  });

  it("closes a forgotten visit at its accurate 8-hour boundary before checking in", async () => {
    await seedVisits(`
      ('v-forgotten', 'gym-a', 'm-a', now() - interval '12 hours', NULL, now() - interval '12 hours')
    `);

    const result = await repository().checkInMember("m-a");
    expect(result.status).toBe("in");

    const closed = await asTenant("gym-a", (tx) =>
      tx.query<{ bounded: boolean }>(
        `SELECT check_out_at = check_in_at + interval '8 hours' AS bounded
           FROM visits WHERE id = 'v-forgotten'`
      )
    );
    // Closed at check-in + 8h, NOT at now: the sweep must not stretch a forgotten
    // visit into a 12-hour workout in the occupancy history.
    expect(closed.rows[0].bounded).toBe(true);
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("closes an idle visit at its activity boundary before checking in", async () => {
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '4 hours', NULL, now() - interval '3 hours')
    `);

    const result = await repository().checkInMember("m-a");
    expect(result.status).toBe("in");

    const closed = await asTenant("gym-a", (tx) =>
      tx.query<{ bounded: boolean }>(
        `SELECT check_out_at = last_activity_at + interval '60 minutes' AS bounded
           FROM visits WHERE id = 'v-idle'`
      )
    );
    expect(closed.rows[0].bounded).toBe(true);
  });

  it("answers already_in when it loses the insert race", async () => {
    // Simulates the loser of two concurrent check-ins: a competing open visit
    // appears between this call's read and its insert. The partial unique index
    // is what turns that into one open visit; `ON CONFLICT DO NOTHING` is what
    // turns it into `already_in` rather than an error.
    const racing = racingTenantDb("gym-a", async (tx) => {
      await tx.query(
        `INSERT INTO visits (id, tenant_id, member_id, check_in_at, last_activity_at)
         VALUES ('race-winner', 'gym-a', 'm-a', now(), now())`
      );
    });

    const result = await createVisitsPg(racing).checkInMember("m-a");

    expect(result.status).toBe("already_in");
    expect(result.visit?.id).toBe("race-winner");
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("leaves exactly one open visit when two check-ins race", async () => {
    const repo = repository();

    // Both calls are issued before either can observe the other's insert.
    const [first, second] = await Promise.all([
      repo.checkInMember("m-a"),
      repo.checkInMember("m-a"),
    ]);

    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual(["already_in", "in"]);
    expect(await openVisitCount("m-a")).toBe(1);

    // And the survivor is the one the winner reported.
    const winner = first.status === "in" ? first : second;
    const open = await asTenant("gym-a", (tx) =>
      tx.query<{ id: string }>(
        "SELECT id FROM visits WHERE member_id = 'm-a' AND check_out_at IS NULL"
      )
    );
    expect(open.rows[0].id).toBe(winner.visit?.id);
  });
});

describe("checkOutMember", () => {
  it("checks out the open visit", async () => {
    await seedVisits(`
      ('v-open', 'gym-a', 'm-a', now() - interval '1 hour', NULL, now() - interval '10 minutes')
    `);

    const result = await repository().checkOutMember("m-a");
    expect(result.status).toBe("out");
    expect(result.visit?.id).toBe("v-open");
    expectIso(result.visit?.checked_out_at ?? null);
    expect(await openVisitCount("m-a")).toBe(0);
  });

  it("answers not_in when the member is not inside", async () => {
    expect(await repository().checkOutMember("m-a")).toEqual({ status: "not_in" });
  });

  it("answers not_in for a second check-out", async () => {
    await seedVisits(`
      ('v-open', 'gym-a', 'm-a', now() - interval '1 hour', NULL, now() - interval '10 minutes')
    `);

    const repo = repository();
    expect((await repo.checkOutMember("m-a")).status).toBe("out");
    // The row lock plus the IS NULL recheck make the second call a no-op instead
    // of a second writer of check_out_at.
    expect((await repo.checkOutMember("m-a")).status).toBe("not_in");
  });

  it("answers not_in for another tenant's member", async () => {
    await seedVisits(`
      ('v-b', 'gym-b', 'm-z', now() - interval '1 hour', NULL, now() - interval '10 minutes')
    `);
    expect((await repository("gym-a").checkOutMember("m-z")).status).toBe("not_in");
    expect(await openVisitCount("m-z", "gym-b")).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// The sweeps - where string comparison would have been silently wrong
// ---------------------------------------------------------------------------

describe("closeStaleVisits", () => {
  it("closes at check-in + 8 hours, not at the current time", async () => {
    await seedVisits(`
      ('v-stale', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours')
    `);

    expect(await repository().closeStaleVisits()).toBe(1);

    const row = await asTenant("gym-a", (tx) =>
      tx.query<{ bounded: boolean }>(
        `SELECT check_out_at = check_in_at + interval '8 hours' AS bounded
           FROM visits WHERE id = 'v-stale'`
      )
    );
    expect(row.rows[0].bounded).toBe(true);
  });

  it("leaves visits inside the window open", async () => {
    await seedVisits(`
      ('v-fresh', 'gym-a', 'm-a', now() - interval '7 hours 59 minutes', NULL, now())
    `);
    expect(await repository().closeStaleVisits()).toBe(0);
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("is idempotent and returns 0 when there is nothing to close", async () => {
    await seedVisits(`
      ('v-stale', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours')
    `);
    const repo = repository();
    expect(await repo.closeStaleVisits()).toBe(1);
    expect(await repo.closeStaleVisits()).toBe(0);
  });

  it("sweeps every tenant but only writes its own rows", async () => {
    await seedVisits(`
      ('v-a', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours'),
      ('v-z', 'gym-b', 'm-z', now() - interval '9 hours', NULL, now() - interval '9 hours')
    `);

    expect(await repository("gym-a").closeStaleVisits()).toBe(1);
    // RLS still confines the UPDATE: gym-a's sweep cannot close gym-b's visit.
    expect(await openVisitCount("m-z", "gym-b")).toBe(1);
  });
});

describe("closeIdleVisits", () => {
  it("closes at last activity + the configured window", async () => {
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '3 hours', NULL, now() - interval '2 hours')
    `);

    expect(await repository().closeIdleVisits()).toBe(1);
    const row = await asTenant("gym-a", (tx) =>
      tx.query<{ bounded: boolean }>(
        `SELECT check_out_at = last_activity_at + interval '60 minutes' AS bounded
           FROM visits WHERE id = 'v-idle'`
      )
    );
    expect(row.rows[0].bounded).toBe(true);
  });

  it("keeps a visit whose activity is inside the window", async () => {
    await seedVisits(`
      ('v-active', 'gym-a', 'm-a', now() - interval '3 hours', NULL, now() - interval '5 minutes')
    `);
    expect(await repository().closeIdleVisits()).toBe(0);
    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("does nothing when the idle window is disabled", async () => {
    await db.exec(`INSERT INTO site_config (tenant_id, key, value)
      VALUES ('gym-a', 'gym_config', '{"idleCheckoutMinutes": 0}'::jsonb)`);
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '3 hours', NULL, now() - interval '2 hours')
    `);

    expect(await repository().closeIdleVisits()).toBe(0);
    expect(await openVisitCount("m-a")).toBe(1);
  });
});

describe("touchMemberVisit", () => {
  it("bumps the activity of an open visit", async () => {
    await seedVisits(`
      ('v-open', 'gym-a', 'm-a', now() - interval '1 hour', NULL, now() - interval '50 minutes')
    `);

    expect(await repository().touchMemberVisit("m-a")).toBe(true);

    const row = await asTenant("gym-a", (tx) =>
      tx.query<{ recent: boolean }>(
        `SELECT last_activity_at > now() - interval '1 minute' AS recent
           FROM visits WHERE id = 'v-open'`
      )
    );
    expect(row.rows[0].recent).toBe(true);
  });

  it("returns false when nobody is inside", async () => {
    expect(await repository().touchMemberVisit("m-a")).toBe(false);
  });

  it("does not revive a stale visit", async () => {
    await seedVisits(`
      ('v-stale', 'gym-a', 'm-a', now() - interval '9 hours', NULL, now() - interval '9 hours')
    `);
    expect(await repository().touchMemberVisit("m-a")).toBe(false);
  });

  it("does not revive an idle visit", async () => {
    await seedVisits(`
      ('v-idle', 'gym-a', 'm-a', now() - interval '3 hours', NULL, now() - interval '2 hours')
    `);
    expect(await repository().touchMemberVisit("m-a")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The concurrency invariant, at the level where it is actually enforced
// ---------------------------------------------------------------------------

describe("the one-open-visit invariant", () => {
  it("is a unique partial index on open visits", async () => {
    const rows = await db.query<{ indisunique: boolean; predicate: string | null }>(
      `SELECT i.indisunique, pg_get_expr(i.indpred, i.indrelid) AS predicate
         FROM pg_index i
         JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname = 'visits_one_open_per_member_idx'`
    );

    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].indisunique).toBe(true);
    // Partial on exactly the open visits: closed history stays unconstrained.
    expect(rows.rows[0].predicate).toBe("(check_out_at IS NULL)");
  });

  it("rejects a second open visit at the database level", async () => {
    await seedVisits(`
      ('v-open', 'gym-a', 'm-a', now() - interval '1 hour', NULL, now() - interval '10 minutes')
    `);

    // Deliberately bypasses the repository: the guarantee must not depend on the
    // application's read-then-insert being correct.
    await expect(
      asTenant("gym-a", (tx) =>
        tx.query(
          `INSERT INTO visits (id, tenant_id, member_id)
           VALUES ('v-second', 'gym-a', 'm-a')`
        )
      )
    ).rejects.toMatchObject({ code: "23505" });

    expect(await openVisitCount("m-a")).toBe(1);
  });

  it("still allows any number of closed visits", async () => {
    await seedVisits(`
      ('v-1', 'gym-a', 'm-a', now() - interval '3 days', now() - interval '3 days', now() - interval '3 days'),
      ('v-2', 'gym-a', 'm-a', now() - interval '2 days', now() - interval '2 days', now() - interval '2 days'),
      ('v-3', 'gym-a', 'm-a', now() - interval '1 day',  now() - interval '1 day',  now() - interval '1 day')
    `);

    const history = await asTenant("gym-a", (tx) =>
      tx.query<{ c: number }>("SELECT count(*)::int AS c FROM visits WHERE member_id = 'm-a'")
    );
    expect(history.rows[0].c).toBe(3);
  });
});

// ---------------------------------------------------------------------------
// Access events
// ---------------------------------------------------------------------------

describe("access events", () => {
  it("records an event with JSON details and a decimal string id", async () => {
    const ok = await repository().recordAccessEvent("m-a", "duplicate_entry", {
      turnstile: "north",
      attempts: 3,
    });
    expect(ok).toBe(true);

    const events = await asTenant("gym-a", (tx) =>
      tx.query<{ id: unknown; details: unknown; created_at: Date | string }>(
        "SELECT id, details, created_at FROM access_events"
      )
    );
    expect(events.rows).toHaveLength(1);

    const listed = await repository().listMemberAccessEvents("m-a");
    expect(listed).toHaveLength(1);
    // BIGINT IDENTITY -> the interface's `id: string`.
    expect(typeof listed[0].id).toBe("string");
    expect(listed[0].id).toMatch(/^\d+$/);
    expect(listed[0].event_type).toBe("duplicate_entry");
    // JSONB round-trips as an object, not as a JSON string.
    expect(listed[0].details).toEqual({ turnstile: "north", attempts: 3 });
    expectIso(listed[0].created_at);
  });

  it("counts only events inside the window", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-a', 'denied',           now() - interval '1 day'),
        ('gym-a', 'm-a', 'duplicate_entry',  now() - interval '2 days'),
        ('gym-a', 'm-a', 'denied',           now() - interval '30 days')
    `);

    expect(await repository().countAccessEvents("m-a", 7)).toBe(2);
    expect(await repository().countAccessEvents("m-a", 60)).toBe(3);
    // The interface's default is 7 days.
    expect(await repository().countAccessEvents("m-a")).toBe(2);
  });

  it("lists a member's events newest first and clamps the limit", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-a', 'denied',          now() - interval '1 hour'),
        ('gym-a', 'm-a', 'duplicate_entry', now() - interval '2 hours')
    `);

    const repo = repository();
    const events = await repo.listMemberAccessEvents("m-a");
    expect(events.map((event) => event.event_type)).toEqual(["denied", "duplicate_entry"]);

    // SQLite clamped to 1..1000: a zero becomes 1, not "everything".
    expect(await repo.listMemberAccessEvents("m-a", 0)).toHaveLength(1);
    expect(await repo.listMemberAccessEvents("m-a", 5000)).toHaveLength(2);
  });

  it("builds alerts for members above the threshold", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-a', 'denied',          now() - interval '1 hour'),
        ('gym-a', 'm-a', 'duplicate_entry', now() - interval '2 hours'),
        ('gym-a', 'm-a', 'denied',          now() - interval '3 hours'),
        ('gym-a', 'm-b', 'denied',          now() - interval '1 hour')
    `);

    const alerts = await repository().listAccessAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      member_id: "m-a",
      member_code: "NX-1",
      full_name: "Alice",
      event_count: 3,
    });
    // DISTINCT, so the repeated `denied` appears once, and deterministically
    // ordered rather than in GROUP_CONCAT's arbitrary order.
    expect(alerts[0].event_types).toEqual(["denied", "duplicate_entry"]);
    expectIso(alerts[0].last_event_at);

    // threshold is strict: ">" not ">=".
    expect(await repository().listAccessAlerts(2)).toHaveLength(1);
    expect(await repository().listAccessAlerts(3)).toHaveLength(0);
  });

  it("lists recent events with the member's code and name", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-b', 'denied', now() - interval '1 hour')
    `);

    const recent = await repository().listRecentAccessEvents();
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({
      member_code: "NX-2",
      full_name: "Bob",
      event_type: "denied",
    });
  });

  it("purges only events older than the window", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-a', 'denied', now() - interval '400 days'),
        ('gym-a', 'm-a', 'denied', now() - interval '1 day')
    `);

    expect(await repository().purgeAccessEvents(365)).toBe(1);
    expect(await repository().countAccessEvents("m-a", 3650)).toBe(1);
  });

  it("refuses to purge on a non-positive window", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type, created_at) VALUES
        ('gym-a', 'm-a', 'denied', now() - interval '400 days')
    `);

    const repo = repository();
    expect(await repo.purgeAccessEvents(0)).toBe(0);
    expect(await repo.purgeAccessEvents(-5)).toBe(0);
    expect(await repo.countAccessEvents("m-a", 3650)).toBe(1);
  });

  it("keeps tenants apart", async () => {
    await db.exec(`
      INSERT INTO access_events (tenant_id, member_id, event_type) VALUES
        ('gym-b', 'm-z', 'denied')
    `);

    expect(await repository("gym-a").listMemberAccessEvents("m-z")).toEqual([]);
    expect(await repository("gym-a").listRecentAccessEvents()).toEqual([]);
    expect(await repository("gym-a").listAccessAlerts()).toEqual([]);
  });
});
