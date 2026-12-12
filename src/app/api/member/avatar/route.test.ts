import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Session tokens are signed; without a secret `createMemberSession` returns null
// and every case would 401 for the wrong reason.
process.env.SESSION_SECRET = "member-avatar-test-secret-123456";
import { NextRequest } from "next/server";
import sharp from "sharp";

import { createTestDatabase, type TestDatabase } from "@/lib/db/postgres/testDatabase";
import { getRepository } from "@/lib/db";

import { resizeAvatar } from "@/lib/images";
import { warmTenantCache } from "@/lib/tenants";
import { MEMBER_COOKIE } from "@/lib/cookies";
import { createMemberSession } from "@/lib/memberSessions";
import { GET as memberAvatar } from "./route";

/**
 * A member reading their own picture.
 *
 * The only interesting property is the one that is easy to get wrong: this must
 * return the session member's picture and nothing else. It takes no member id, so
 * there is no object reference to tamper with — but that is exactly the kind of
 * decision a later "helpful" change adds a parameter to, so it is asserted.
 */

/** The tenant under test, reachable as gym-a.test. */
const TENANT = "gym-a";
const HOST = "gym-a.test";

let store: TestDatabase;
let memberId: string;
let otherMemberId: string;
let token: string;

beforeAll(async () => {
  store = await createTestDatabase();
  // The harness seeds `gym-a`/`gym-b` but with no domains, so give this gym a
  // host: the routes resolve the tenant from the Host header, and working in the
  // default tenant would mean seeding a tenant the harness does not create.
  await store.db.exec(`UPDATE tenants SET domains = '["gym-a.test"]'::jsonb WHERE id = 'gym-a'`);
  // The Host→tenant map is cached; without a warm the resolution falls back to
  // the default tenant and every session check fails as a tenant mismatch.
  await warmTenantCache();
  const repo = getRepository(TENANT);

  for (const [code, name] of [
    ["NX-A1", "Own Member"],
    ["NX-A2", "Other Member"],
  ] as const) {
    await repo.saveMember({
      memberCode: code,
      fullName: name,
      email: `${code.toLowerCase()}@example.test`,
      pinCode: "1234",
      tierName: "Standard",
      hasAIAccess: false,
      subscriptionStatus: "active",
      expiresAt: "2030-01-01",
    });
  }

  const own = await repo.authenticateMember("NX-A1", "1234");
  const other = await repo.authenticateMember("NX-A2", "1234");
  memberId = own!.id;
  otherMemberId = other!.id;

  // A real resized avatar through the production path.
  const raw = Buffer.alloc(300 * 300 * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 41) % 256;
  const jpeg = await sharp(raw, { raw: { width: 300, height: 300, channels: 3 } })
    .jpeg()
    .toBuffer();
  const resized = await resizeAvatar(jpeg);
  await repo.setMemberAvatar({
    memberId,
    data: resized.data,
    mimeType: resized.mimeType,
    width: resized.width,
    height: resized.height,
    sizeBytes: resized.sizeBytes,
  });

  const req = new NextRequest(`http://${HOST}/api/auth/member`, {
    method: "POST",
    headers: { "user-agent": "Vitest", "x-forwarded-for": "127.0.0.1" },
  });
  token = (await createMemberSession(TENANT, memberId, req))!;
});

afterAll(async () => {
  await store.close();
});

function request(cookie?: string): NextRequest {
  const headers: Record<string, string> = { host: HOST, "x-forwarded-for": "127.0.0.1" };
  if (cookie) headers.cookie = cookie;
  return new NextRequest(`http://${HOST}/api/member/avatar`, { method: "GET", headers });
}

describe("GET /api/member/avatar", () => {
  it("serves the signed-in member's own picture", async () => {
    const res = await memberAvatar(request(`${MEMBER_COOKIE}=${token}`));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toContain("private");
    expect((await res.arrayBuffer()).byteLength).toBeGreaterThan(0);
  });

  it("does not expose another member's picture", async () => {
    // The other member has no avatar at all, so a leak here would be visible as a
    // 200 instead of a 404.
    const other = await createMemberSession(
      TENANT,
      otherMemberId,
      new NextRequest(`http://${HOST}/api/auth/member`, {
        method: "POST",
        headers: { "user-agent": "Vitest", "x-forwarded-for": "127.0.0.1" },
      })
    );
    const res = await memberAvatar(request(`${MEMBER_COOKIE}=${other}`));
    expect(res.status).toBe(404);
  });

  it("ignores a memberId query parameter entirely", async () => {
    // Proves the handler reads the session, not the URL. If a later change adds
    // `?memberId=`, this fails.
    const other = await createMemberSession(
      TENANT,
      otherMemberId,
      new NextRequest(`http://${HOST}/api/auth/member`, {
        method: "POST",
        headers: { "user-agent": "Vitest", "x-forwarded-for": "127.0.0.1" },
      })
    );
    const headers: Record<string, string> = {
      host: HOST,
      "x-forwarded-for": "127.0.0.1",
      cookie: `${MEMBER_COOKIE}=${other}`,
    };
    const req = new NextRequest(
      `http://${HOST}/api/member/avatar?memberId=${encodeURIComponent(memberId)}`,
      { method: "GET", headers }
    );
    const res = await memberAvatar(req);
    // The signed-in member has no picture; the id in the URL must not change that.
    expect(res.status).toBe(404);
  });

  it("401s without a member session", async () => {
    const res = await memberAvatar(request());
    expect(res.status).toBe(401);
  });
});
