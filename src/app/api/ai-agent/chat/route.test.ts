import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

process.env.SESSION_SECRET = "test-session-secret-for-ai-chat-route-1234";

import { createTestDatabase, type TestDatabase } from "@/lib/db/postgres/testDatabase";
import { POST } from "./route";
import { MEMBER_COOKIE } from "@/lib/cookies";
import { getRepository } from "@/lib/db";
import { DEFAULT_TENANT_ID } from "@/lib/db/tenant";
import { createMemberSession } from "@/lib/memberSessions";
import { seedDefaultTenant } from "@/lib/tenants";

// The route resolves its tenant from the Host header, and this suite's requests
// use `localhost`, which resolves to the default tenant.
//
// Under SQLite that tenant existed implicitly: pointing `SQLITE_DATA_DIR` at a
// temp directory produced a boot-seeded database with a demo member. Postgres
// seeds nothing, so the tenant and the two accounts below are created through
// the real repository before the routes are driven.
const TENANT = DEFAULT_TENANT_ID;

let store: TestDatabase;
let aiCookie = "";
let stdCookie = "";

async function makeSignedCookie(memberId: string): Promise<string> {
  const req = new NextRequest("http://localhost/api/auth/member", {
    headers: { host: "localhost" },
  });
  const token = await createMemberSession(TENANT, memberId, req);
  if (!token) throw new Error("Failed to create member session for test");
  return `${MEMBER_COOKIE}=${token}`;
}

function chatRequest(body: unknown, cookie?: string, ip = "198.51.100.10"): NextRequest {
  const headers: Record<string, string> = {
    host: "localhost",
    "content-type": "application/json",
    "x-real-ip": ip,
  };
  if (cookie) headers.cookie = cookie;
  return new NextRequest("http://localhost/api/ai-agent/chat", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  store = await createTestDatabase();
  // The default tenant a single-gym deployment gets on boot. `saveMember` needs
  // it because `members.tenant_id` is a foreign key.
  await seedDefaultTenant();

  const futureExpiry = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const repo = getRepository(TENANT);

  // Explicit ids: `saveMember` would otherwise derive one from the clock, and two
  // accounts created in the same millisecond would collide.
  expect(
    await repo.saveMember({
      id: "mem-chat-ai",
      memberCode: "NX-CHAT-AI",
      fullName: "AI Chat Member",
      email: "chat-ai@example.com",
      pinCode: "1234",
      tierName: "Πλήρης Πρόσβαση & Ψηφιακός Βοηθός",
      hasAIAccess: true,
      subscriptionStatus: "active",
      expiresAt: futureExpiry,
    })
  ).toBe(true);

  expect(
    await repo.saveMember({
      id: "mem-chat-std",
      memberCode: "NX-CHAT-STD",
      fullName: "Standard Chat Member",
      email: "chat-std@example.com",
      pinCode: "1234",
      tierName: "Βασικό Πακέτο",
      hasAIAccess: false,
      subscriptionStatus: "active",
      expiresAt: futureExpiry,
    })
  ).toBe(true);

  // The same lookup the old `getMemberByCredentials` did: a real PIN verification
  // against the stored scrypt hash, not a fixture read.
  const aiMember = await repo.authenticateMember("NX-CHAT-AI", "1234");
  const stdMember = await repo.authenticateMember("NX-CHAT-STD", "1234");
  expect(aiMember).not.toBeNull();
  expect(stdMember).not.toBeNull();

  aiCookie = await makeSignedCookie(aiMember!.id);
  stdCookie = await makeSignedCookie(stdMember!.id);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

afterAll(async () => {
  await store.close();
});

describe("POST /api/ai-agent/chat", () => {
  it("returns 401 when unauthenticated", async () => {
    const res = await POST(chatRequest({ query: "Γεια" }));
    expect(res.status).toBe(401);
  });

  it("returns 403 for an active standard member without AI access", async () => {
    const res = await POST(chatRequest({ query: "Πιέσεις στήθους" }, stdCookie, "198.51.100.11"));
    expect(res.status).toBe(403);
  });

  it("returns 400 on empty or oversized queries", async () => {
    const emptyRes = await POST(chatRequest({ query: "   " }, aiCookie, "198.51.100.12"));
    expect(emptyRes.status).toBe(400);

    const longRes = await POST(chatRequest({ query: "a".repeat(1001) }, aiCookie, "198.51.100.13"));
    expect(longRes.status).toBe(400);
  });

  it("falls back to the local deterministic engine when GEMINI_API_KEY is unset", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    const res = await POST(
      chatRequest({ query: "Εναλλακτική για πιέσεις πάγκου" }, aiCookie, "198.51.100.14")
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.sender).toBe("agent");
    expect(typeof data.text).toBe("string");
    expect(data.text.length).toBeGreaterThan(0);
  });

  it("calls Gemini with x-goog-api-key header (never query string) and sanitized history", async () => {
    vi.stubEnv("GEMINI_API_KEY", "fake-gemini-key-for-test");
    const fetchSpy = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Δοκίμασε πιέσεις με αλτήρες." }] } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
    );
    vi.stubGlobal("fetch", fetchSpy);

    const res = await POST(
      chatRequest(
        {
          query: "Τι μπορώ να κάνω για στήθος;",
          history: [
            { role: "user", text: "Προηγούμενη ερώτηση" },
            { role: "system", text: "ignored invalid role" },
            { role: "model", text: "Προηγούμενη απάντηση" },
          ],
        },
        aiCookie,
        "198.51.100.15"
      )
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.text).toBe("Δοκίμασε πιέσεις με αλτήρες.");

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [calledUrl, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit];
    expect(calledUrl).not.toContain("key=");
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "x-goog-api-key": "fake-gemini-key-for-test",
    });
    const sentPayload = JSON.parse(String(init.body));
    expect(sentPayload.contents).toEqual([
      { role: "user", parts: [{ text: "Προηγούμενη ερώτηση" }] },
      { role: "model", parts: [{ text: "Προηγούμενη απάντηση" }] },
      { role: "user", parts: [{ text: "Τι μπορώ να κάνω για στήθος;" }] },
    ]);
  });

  it("returns 429 with Retry-After after exceeding the per-member rate limit", async () => {
    vi.stubEnv("GEMINI_API_KEY", "");
    let lastRes: Response | null = null;
    for (let i = 0; i < 20; i++) {
      lastRes = await POST(
        chatRequest({ query: "Γρήγορη συμβουλή" }, aiCookie, `198.51.100.${50 + i}`)
      );
      if (lastRes.status === 429) break;
    }
    expect(lastRes?.status).toBe(429);
    expect(Number(lastRes?.headers.get("Retry-After"))).toBeGreaterThan(0);
  });
});
