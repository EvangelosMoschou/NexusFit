import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The guard refuses to guess when no DSN is configured, which is correct in
// production — and would make every case below short-circuit for the wrong
// reason. The value is never dialled: `setTestPool` replaces the pool, so this
// only satisfies the "is a database configured at all" precondition.
process.env.DATABASE_URL = "postgres://test:test@127.0.0.1:5432/test";
import { createTestDatabase, type TestDatabase } from "@/lib/db/postgres/testDatabase";
import { setTestPool } from "@/lib/db/postgres/pool";
import { checkRoleBoundary, resetRoleBoundary } from "@/lib/db/postgres/roleGuard";
import { GET as health } from "@/app/api/health/route";

/**
 * The guard that stops a deployment from serving leaked data.
 *
 * The tenant boundary is a row-level policy, and a superuser bypasses every
 * policy. So a `DATABASE_URL` that names the owner role produces a service that
 * looks completely healthy — every query returns rows, every page renders — while
 * one gym's members and visits are readable by another. Nothing else in the suite
 * can catch that, because every other test connects as the correct role by
 * construction.
 *
 * These tests drive the guard in both directions, and then through the health
 * endpoint, which is the thing that actually drains a container.
 */

let store: TestDatabase;

beforeAll(async () => {
  store = await createTestDatabase();
});

afterEach(() => {
  // The result is memoised per process, so it must be cleared between cases.
  resetRoleBoundary();
});

afterAll(async () => {
  await store.close();
});

/** A pool whose `connect()` reports the given role attributes. */
function poolReporting(rolname: string, rolsuper: boolean) {
  return {
    connect: async () => ({
      query: async () => ({ rows: [{ rolname, rolsuper }] }),
      release: () => undefined,
    }),
  };
}

describe("checkRoleBoundary", () => {
  it("passes for the non-superuser application role", async () => {
    setTestPool(poolReporting("nexusfit_app", false) as never);
    const boundary = await checkRoleBoundary();

    expect(boundary.ok).toBe(true);
    expect(boundary.role).toBe("nexusfit_app");
    expect(boundary.detail).toContain("NOSUPERUSER");
  });

  it("fails for a superuser, and says why in terms of the tenant boundary", async () => {
    setTestPool(poolReporting("nexusfit_owner", true) as never);
    const boundary = await checkRoleBoundary();

    expect(boundary.ok).toBe(false);
    expect(boundary.role).toBe("nexusfit_owner");
    // The message has to name the consequence, not just the attribute: an operator
    // reading "rolsuper=true" in a log will not necessarily know what breaks.
    expect(boundary.detail).toMatch(/superuser/i);
    expect(boundary.detail).toMatch(/isolation/i);
  });

  it("fails closed when the role cannot be read at all", async () => {
    // A boundary that cannot be verified must not be assumed to hold.
    setTestPool({
      connect: async () => ({
        query: async () => {
          throw new Error("connection refused");
        },
        release: () => undefined,
      }),
    } as never);

    const boundary = await checkRoleBoundary();
    expect(boundary.ok).toBe(false);
    expect(boundary.detail).toMatch(/could not verify/i);
  });

  it("memoises the answer rather than querying on every call", async () => {
    let calls = 0;
    setTestPool({
      connect: async () => ({
        query: async () => {
          calls += 1;
          return { rows: [{ rolname: "nexusfit_app", rolsuper: false }] };
        },
        release: () => undefined,
      }),
    } as never);

    await checkRoleBoundary();
    await checkRoleBoundary();
    await checkRoleBoundary();

    expect(calls).toBe(1);
  });
});

describe("GET /api/health", () => {
  it("answers 200 when tenant isolation is enforced", async () => {
    setTestPool(poolReporting("nexusfit_app", false) as never);
    const res = await health();

    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      database: { role: string; tenantIsolation: string };
    };
    expect(body.ok).toBe(true);
    expect(body.database.tenantIsolation).toBe("enforced");
    expect(body.database.role).toBe("nexusfit_app");
  });

  it("answers 503 when the app is connected as a superuser", async () => {
    setTestPool(poolReporting("nexusfit_owner", true) as never);
    const res = await health();

    // 503 is what fails the container healthcheck in the Compose stack, so the
    // deployment stops receiving traffic instead of leaking rows.
    expect(res.status).toBe(503);
    const body = (await res.json()) as {
      ok: boolean;
      database: { tenantIsolation: string; detail: string };
    };
    expect(body.ok).toBe(false);
    expect(body.database.tenantIsolation).toBe("NOT ENFORCED");
  });
});
