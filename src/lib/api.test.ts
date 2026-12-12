import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { NextRequest, NextResponse } from "next/server";

process.env.ADMIN_PASSWORD = "test-admin-password";

import { createTestDatabase, type TestDatabase } from "@/lib/db/postgres/testDatabase";
import { adminRoute, jsonError, jsonOk } from "./api";
import { adminSessionToken } from "./adminAuth";
import { DEFAULT_TENANT_ID } from "./db/tenant";
import { createTenant, seedDefaultTenant, warmTenantCache } from "./tenants";

// The wrappers themselves are pure, but the guards they compose are not:
// `adminRoute` resolves the tenant through the registry and then verifies the
// session against it, which reads `tenants` and `staff_sessions`. Under SQLite
// those came from a temp data directory; here they come from the shared test
// database, so the isolation case below exercises the real row-level boundary
// instead of two files that happened to be separate.
let store: TestDatabase;
let adminToken: string;

beforeAll(async () => {
  store = await createTestDatabase();
  await seedDefaultTenant();
  // Issued after the tenant exists, because the token is derived from that
  // tenant's admin password hash and persisted as a staff session row.
  adminToken = (await adminSessionToken(DEFAULT_TENANT_ID))!;
  expect(adminToken).toBeTruthy();
});

afterAll(async () => {
  await store.close();
});

// A hand-built Request does not carry a `host` header, so set it (plus the
// proxy-forwarded variant the resolver also accepts) explicitly.
const makeRequest = (cookie?: string, host = "localhost") => {
  const headers: Record<string, string> = { host, "x-forwarded-host": host };
  if (cookie) headers.cookie = cookie;

  return new NextRequest(`http://${host}/api/admin/config`, { headers });
};

describe("adminRoute", () => {
  it("rejects requests without an admin session cookie", async () => {
    const handler = adminRoute(() => NextResponse.json({ success: true }), "boom");
    const res = await handler(makeRequest());

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Unauthorized" });
  });

  it("rejects requests with a tampered cookie", async () => {
    const handler = adminRoute(() => NextResponse.json({ success: true }), "boom");
    const res = await handler(makeRequest("nexusfit_admin=deadbeef"));

    expect(res.status).toBe(401);
  });

  it("lets authenticated requests through to the handler", async () => {
    const handler = adminRoute(
      () => NextResponse.json({ success: true, config: { gymName: "NEXUS" } }),
      "boom"
    );
    const res = await handler(makeRequest(`nexusfit_admin=${adminToken}`));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, config: { gymName: "NEXUS" } });
  });

  it("wraps handler errors in a 500 envelope with the given message", async () => {
    const handler = adminRoute(() => {
      throw new Error("db down");
    }, "Failed to load config");
    const res = await handler(makeRequest(`nexusfit_admin=${adminToken}`));

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ success: false, error: "Failed to load config" });
  });
});

describe("adminRoute tenant isolation", () => {
  it("hands the resolved tenant to the handler", async () => {
    const handler = adminRoute(
      (_req, tenantId) => NextResponse.json({ success: true, tenantId }),
      "boom"
    );
    const res = await handler(makeRequest(`nexusfit_admin=${adminToken}`));

    expect(await res.json()).toEqual({ success: true, tenantId: DEFAULT_TENANT_ID });
  });

  it("does not accept one tenant's admin session on another tenant's host", async () => {
    // A second gym with its own admin password. `gym-a` is seeded by the test
    // database, but with a placeholder hash and no domains, so it has no admin
    // password to mint a session from. This one is provisioned the way an
    // operator would: through `createTenant`, which hashes the password and
    // registers the domain the request below resolves through.
    expect(
      await createTenant({
        id: "gym-a-isolation",
        name: "Gym A Test",
        domains: ["gym-a.test"],
        adminPassword: "secret-a",
      })
    ).toBe(true);

    // The Host -> tenant map is cached, so await a refresh rather than relying on
    // the fire-and-forget one `createTenant` starts: otherwise the request below
    // can race the cache and resolve to the default tenant, which would make the
    // 200 case pass for the wrong reason.
    await warmTenantCache();

    const secondTenant = "gym-a-isolation";
    const handler = adminRoute(
      (_req, tenantId) => NextResponse.json({ success: true, tenantId }),
      "boom"
    );

    const secondToken = (await adminSessionToken(secondTenant))!;
    expect(secondToken).toBeTruthy();

    // The second gym's own session works on its host...
    const allowed = await handler(makeRequest(`nexusfit_admin=${secondToken}`, "gym-a.test"));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ success: true, tenantId: secondTenant });

    // ...but the default tenant's session must not unlock it.
    const crossTenant = await handler(makeRequest(`nexusfit_admin=${adminToken}`, "gym-a.test"));
    expect(crossTenant.status).toBe(401);
  });
});

describe("json envelope helpers", () => {
  it("jsonOk returns success:true with merged data", async () => {
    const res = jsonOk({ config: { gymName: "NEXUS" } });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true, config: { gymName: "NEXUS" } });
  });

  it("jsonError returns success:false with a stable code and optional message", async () => {
    const res = jsonError("Not authenticated", 401);

    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ success: false, error: "Not authenticated" });

    const withMessage = jsonError("Rate limited", 429, "Πολλές αιτήσεις.");
    expect(await withMessage.json()).toEqual({
      success: false,
      error: "Rate limited",
      message: "Πολλές αιτήσεις.",
    });
  });
});
