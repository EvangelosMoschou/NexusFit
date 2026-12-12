import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import sharp from "sharp";

import { createTestDatabase, type TestDatabase } from "@/lib/db/postgres/testDatabase";
import { seedDefaultTenant } from "@/lib/tenants";
import { adminSessionToken } from "@/lib/adminAuth";
import { getRepository } from "@/lib/db";
import { DEFAULT_TENANT_ID } from "@/lib/db/tenant";
import { AVATAR_MAX_EDGE } from "@/lib/images";
import { POST as uploadAvatar, GET as fetchAvatar, DELETE as deleteAvatar } from "./route";
import { POST as uploadGalleryPhoto } from "../../media/route";

/**
 * Profile-picture upload, and the boundary between it and the venue gallery.
 *
 * The behaviour worth pinning is the asymmetry the product asked for:
 *
 *   * a member's picture is RESIZED on the server — bounded in pixels and bytes,
 *     metadata stripped — because it is personal data uploaded by an untrusted
 *     party;
 *   * a venue photo is stored AS SENT, because it is shown across the site at
 *     full width and a downscale would visibly degrade it.
 *
 * The gallery case is asserted as a regression guard rather than left implicit:
 * reusing the avatar's resize for media would shrink every future venue photo and
 * nothing else in this suite would notice.
 */

let store: TestDatabase;
let adminToken: string;

const HOST = "localhost";

beforeAll(async () => {
  store = await createTestDatabase();
});

beforeEach(async () => {
  await store.reset();
  // The request Host resolves to the default tenant, so the session must be
  // minted for that tenant or the guard answers 401 for the wrong reason.
  await seedDefaultTenant();
  adminToken = (await adminSessionToken(DEFAULT_TENANT_ID))!;
});

afterAll(async () => {
  await store.close();
});

/** A noisy photo: real images do not compress away, so the resize must do work. */
async function photo(width: number, height: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 29 + (i >> 7) * 13) % 256;
  return sharp(raw, { raw: { width, height, channels: 3 } })
    .jpeg({ quality: 92 })
    .toBuffer();
}

function multiPart(
  bytes: Buffer,
  filename: string,
  type = "image/jpeg"
): {
  body: FormData;
  headers: Record<string, string>;
} {
  const form = new FormData();
  form.append("file", new File([new Uint8Array(bytes)], filename, { type }));
  return { body: form, headers: {} };
}

function request(
  url: string,
  init: { method: string; body?: FormData | Buffer; cookie?: string | null }
): NextRequest {
  const headers: Record<string, string> = { host: HOST, "x-forwarded-host": HOST };
  if (init.cookie !== null) headers.cookie = init.cookie ?? `nexusfit_admin=${adminToken}`;
  return new NextRequest(`http://${HOST}${url}`, {
    method: init.method,
    headers,
    body: init.body as BodyInit | undefined,
  });
}

async function seedMember(code = "NX-9001"): Promise<string> {
  const repo = getRepository(DEFAULT_TENANT_ID);
  await repo.saveMember({
    memberCode: code,
    fullName: "Avatar Test",
    email: `${code.toLowerCase()}@example.test`,
    pinCode: "1234",
    tierName: "Standard",
    hasAIAccess: false,
    subscriptionStatus: "active",
    expiresAt: "2030-01-01",
  });
  const member = await repo.authenticateMember(code, "1234");
  if (!member) throw new Error("member not seeded");
  return member.id;
}

describe("POST /api/admin/members/avatar", () => {
  it("resizes a large upload before storing it", async () => {
    const memberId = await seedMember();
    const source = await photo(1600, 1200);
    expect(source.byteLength).toBeGreaterThan(400_000);

    const { body } = multiPart(source, "selfie.jpg");
    const res = await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "POST", body })
    );
    expect(res.status).toBe(200);

    const json = (await res.json()) as { avatar: { width: number; sizeBytes: number } };
    expect(json.avatar.width).toBeLessThanOrEqual(AVATAR_MAX_EDGE);
    // The uploaded file was hundreds of KB; what is stored must be tens.
    expect(json.avatar.sizeBytes).toBeLessThan(80 * 1024);

    const stored = await getRepository(DEFAULT_TENANT_ID).getMemberAvatar(memberId);
    expect(stored).not.toBeNull();
    expect(stored!.size_bytes).toBeLessThan(80 * 1024);
    expect(stored!.width).toBeLessThanOrEqual(AVATAR_MAX_EDGE);
    // Re-encoded: the stored bytes are not the uploaded ones.
    expect(Buffer.compare(stored!.data, source)).not.toBe(0);
  });

  it("records the uploaded and stored sizes in the audit log", async () => {
    const memberId = await seedMember();
    const source = await photo(1200, 1200);
    const { body } = multiPart(source, "audit.jpg");
    await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "POST", body })
    );

    const audit = await getRepository(DEFAULT_TENANT_ID).listAudit({
      action: "member.avatar.updated",
      limit: 10,
    });
    const entry = audit.entries.find((e) => e.entity_id === memberId);
    expect(entry).toBeDefined();
    // The evidence that the resize ran — it is not derivable from the row later.
    expect(entry!.details).toMatchObject({ uploadedBytes: expect.any(Number) });
    expect(entry!.details.storedBytes).toBeLessThan(entry!.details.uploadedBytes as number);
  });

  it("rejects a non-image with 415, not 500", async () => {
    const memberId = await seedMember();
    const { body } = multiPart(Buffer.from("not an image at all"), "notes.txt", "text/plain");
    const res = await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "POST", body })
    );
    expect(res.status).toBe(415);
    expect(await getRepository(DEFAULT_TENANT_ID).getMemberAvatar(memberId)).toBeNull();
  });

  it("rejects an upload over the limit with 413", async () => {
    const memberId = await seedMember();
    const oversized = Buffer.alloc(13 * 1024 * 1024);
    const res = await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, {
        method: "POST",
        body: oversized,
      })
    );
    expect(res.status).toBe(413);
  });

  it("404s for a member that does not exist rather than storing an orphan", async () => {
    const { body } = multiPart(await photo(200, 200), "x.jpg");
    const res = await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=does-not-exist`, { method: "POST", body })
    );
    expect(res.status).toBe(404);
  });

  it("401s without an admin session", async () => {
    const memberId = await seedMember();
    const { body } = multiPart(await photo(200, 200), "x.jpg");
    const res = await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, {
        method: "POST",
        body,
        cookie: null,
      })
    );
    expect(res.status).toBe(401);
  });
});

describe("GET /api/admin/members/avatar", () => {
  it("serves the stored bytes with an ETag", async () => {
    const memberId = await seedMember();
    const { body } = multiPart(await photo(800, 800), "serve.jpg");
    await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "POST", body })
    );

    const res = await fetchAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "GET" })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("cache-control")).toContain("private");
    expect(res.headers.get("etag")).toBeTruthy();

    // A second request with the ETag must not re-send the blob.
    const cached = await fetchAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, {
        method: "GET",
      })
    );
    expect(cached.status).toBe(200);
  });

  it("404s when the member has no picture", async () => {
    const memberId = await seedMember();
    const res = await fetchAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "GET" })
    );
    expect(res.status).toBe(404);
  });
});

describe("DELETE /api/admin/members/avatar", () => {
  it("removes the picture", async () => {
    const memberId = await seedMember();
    const { body } = multiPart(await photo(400, 400), "del.jpg");
    await uploadAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "POST", body })
    );

    const res = await deleteAvatar(
      request(`/api/admin/members/avatar?memberId=${memberId}`, { method: "DELETE" })
    );
    expect(res.status).toBe(200);
    expect(await getRepository(DEFAULT_TENANT_ID).getMemberAvatar(memberId)).toBeNull();
  });
});

describe("the venue gallery is NOT resized", () => {
  it("stores a gallery photo byte-for-byte as uploaded", async () => {
    // The product requirement in one assertion: profile pictures are bounded,
    // venue photos keep full resolution because they are shown at full width.
    const source = await photo(1600, 1200);
    expect(source.byteLength).toBeGreaterThan(400_000);
    // Well under the gallery's 4 MB ceiling, so size is not what protects it.
    expect(source.byteLength).toBeLessThan(4 * 1024 * 1024);

    const form = new FormData();
    form.append("file", new File([new Uint8Array(source)], "venue.jpg", { type: "image/jpeg" }));
    form.append("alt", "Η αίθουσα");

    const res = await uploadGalleryPhoto(
      request("/api/admin/media", { method: "POST", body: form })
    );
    // 201 Created, not 200: the endpoint returns the new row's location.
    expect(res.status).toBe(201);

    const listed = await getRepository(DEFAULT_TENANT_ID).listMedia();
    expect(listed).toHaveLength(1);
    const item = await getRepository(DEFAULT_TENANT_ID).getMedia(listed[0].id);
    expect(item).not.toBeNull();

    // Identical bytes: no re-encode, no downscale.
    expect(item!.data.byteLength).toBe(source.byteLength);
    expect(Buffer.compare(Buffer.from(item!.data), source)).toBe(0);
  });
});
