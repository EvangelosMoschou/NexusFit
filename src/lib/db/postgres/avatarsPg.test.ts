import { readFileSync } from "node:fs";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { migrationFiles } from "./testMigrations";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import sharp from "sharp";
import { withTenant, type TenantDb } from "./client";
import { createMembersPg } from "./membersPg";
import { resizeAvatar } from "@/lib/images";

// Member profile pictures on Postgres.
//
// The CRUD is uninteresting; what matters is what the storage decision buys and
// what it must not break:
//
//   * a picture is scoped to its member AND its tenant — a member id from one gym
//     must not reach another gym's photo, which is why this uses a real RLS
//     boundary rather than two objects;
//   * erasing a member must take the picture with them. The row is personal data,
//     so it is a foreign-key cascade rather than a cleanup someone must remember;
//   * reading the roster must never load blobs. That separation is the reason the
//     table exists, so it is asserted rather than assumed.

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
  memberCode: "NX-2001",
  fullName: "Μαρία Ιωάννου",
  email: "maria@example.test",
  pinCode: "1234",
  tierName: "Standard",
  hasAIAccess: false,
  subscriptionStatus: "active",
  expiresAt: "2030-01-01",
};

/** A real resized avatar, produced by the same path production uses. */
async function avatarBytes() {
  const raw = Buffer.alloc(400 * 400 * 3);
  for (let i = 0; i < raw.length; i += 1) raw[i] = (i * 53) % 256;
  const jpeg = await sharp(raw, { raw: { width: 400, height: 400, channels: 3 } })
    .jpeg()
    .toBuffer();
  return resizeAvatar(jpeg);
}

async function seedMember(tenantId = "gym-a", code = baseMember.memberCode) {
  const repo = repository(tenantId);
  await repo.saveMember({ ...baseMember, memberCode: code });
  // `authenticateMember` is the exported way to resolve a code to a row.
  const member = await repo.authenticateMember(code, baseMember.pinCode);
  if (!member) throw new Error("member not seeded");
  return member;
}

describe("member avatars on Postgres", () => {
  beforeAll(async () => {
    db = new PGlite();
    for (const name of MIGRATIONS) await db.exec(migration(name));
  });

  beforeEach(async () => {
    // CASCADE so the avatar rows go with their members.
    await db.exec(`TRUNCATE member_avatars, members RESTART IDENTITY CASCADE;`);
    await db.exec(`
      INSERT INTO tenants (id, name, admin_password_hash) VALUES
        ('gym-a', 'Gym A', 'x'),
        ('gym-b', 'Gym B', 'x')
      ON CONFLICT (id) DO NOTHING;
    `);
  });

  afterAll(async () => {
    await db.close();
  });

  it("stores a picture and reads the same bytes back", async () => {
    const member = await seedMember();
    const avatar = await avatarBytes();
    const repo = repository();

    expect(
      await repo.setMemberAvatar({
        memberId: member.id,
        data: avatar.data,
        mimeType: avatar.mimeType,
        width: avatar.width,
        height: avatar.height,
        sizeBytes: avatar.sizeBytes,
      })
    ).toBe(true);

    const stored = await repo.getMemberAvatar(member.id);
    expect(stored).not.toBeNull();
    expect(Buffer.compare(stored!.data, avatar.data)).toBe(0);
    expect(stored!.mime_type).toBe("image/jpeg");
    expect(stored!.width).toBe(avatar.width);
  });

  it("replaces rather than accumulates when re-uploaded", async () => {
    const member = await seedMember();
    const repo = repository();
    const first = await avatarBytes();

    await repo.setMemberAvatar({
      memberId: member.id,
      data: first.data,
      mimeType: first.mimeType,
      width: first.width,
      height: first.height,
      sizeBytes: first.sizeBytes,
    });
    // A visibly different second picture.
    const second = await resizeAvatar(
      await sharp({ create: { width: 64, height: 64, channels: 3, background: "#ff0000" } })
        .jpeg()
        .toBuffer()
    );
    await repo.setMemberAvatar({
      memberId: member.id,
      data: second.data,
      mimeType: second.mimeType,
      width: second.width,
      height: second.height,
      sizeBytes: second.sizeBytes,
    });

    const rows = await withTenant(db, "gym-a", async (tx) => {
      const r = await tx.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM member_avatars WHERE member_id = $1`,
        [member.id]
      );
      return r.rows[0].n;
    });
    expect(rows).toBe(1);

    const stored = await repo.getMemberAvatar(member.id);
    expect(stored!.width).toBe(64);
  });

  it("reports metadata without loading the bytes", async () => {
    const member = await seedMember();
    const repo = repository();
    const avatar = await avatarBytes();
    await repo.setMemberAvatar({
      memberId: member.id,
      data: avatar.data,
      mimeType: avatar.mimeType,
      width: avatar.width,
      height: avatar.height,
      sizeBytes: avatar.sizeBytes,
    });

    const meta = await repo.getMemberAvatarMeta(member.id);
    expect(meta).not.toBeNull();
    expect(meta!.size_bytes).toBe(avatar.sizeBytes);
    // The whole reason for a separate method: this shape has no bytes at all.
    expect(Object.keys(meta!)).not.toContain("data");
  });

  it("returns null for a member who has no picture", async () => {
    const member = await seedMember();
    const repo = repository();
    expect(await repo.getMemberAvatar(member.id)).toBeNull();
    expect(await repo.getMemberAvatarMeta(member.id)).toBeNull();
  });

  it("deletes a picture", async () => {
    const member = await seedMember();
    const repo = repository();
    const avatar = await avatarBytes();
    await repo.setMemberAvatar({
      memberId: member.id,
      data: avatar.data,
      mimeType: avatar.mimeType,
      width: avatar.width,
      height: avatar.height,
      sizeBytes: avatar.sizeBytes,
    });

    expect(await repo.deleteMemberAvatar(member.id)).toBe(true);
    expect(await repo.getMemberAvatar(member.id)).toBeNull();
    // Deleting again reports "nothing to delete" rather than throwing.
    expect(await repo.deleteMemberAvatar(member.id)).toBe(false);
  });

  it("removes the picture when the member is erased (GDPR)", async () => {
    const member = await seedMember();
    const repo = repository();
    const avatar = await avatarBytes();
    await repo.setMemberAvatar({
      memberId: member.id,
      data: avatar.data,
      mimeType: avatar.mimeType,
      width: avatar.width,
      height: avatar.height,
      sizeBytes: avatar.sizeBytes,
    });

    await repo.eraseMember(member.id);

    // A photo of a person who exercised erasure must not survive the erasure.
    const left = await withTenant(db, "gym-a", async (tx) => {
      const r = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM member_avatars`);
      return r.rows[0].n;
    });
    expect(left).toBe(0);
  });

  it("cannot read one tenant's picture from the other tenant", async () => {
    const member = await seedMember("gym-a");
    const avatar = await avatarBytes();
    await repository("gym-a").setMemberAvatar({
      memberId: member.id,
      data: avatar.data,
      mimeType: avatar.mimeType,
      width: avatar.width,
      height: avatar.height,
      sizeBytes: avatar.sizeBytes,
    });

    // Same member id, different tenant context: the policy must hide the row even
    // though the id is correct and unique.
    expect(await repository("gym-b").getMemberAvatar(member.id)).toBeNull();
    expect(await repository("gym-b").getMemberAvatarMeta(member.id)).toBeNull();

    // And it is still there for the tenant that owns it.
    expect(await repository("gym-a").getMemberAvatar(member.id)).not.toBeNull();
  });
});
