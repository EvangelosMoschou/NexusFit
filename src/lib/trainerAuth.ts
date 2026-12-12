import type { NextRequest } from "next/server";
import { TRAINER_COOKIE, buildSessionCookie } from "@/lib/cookies";
import { getRepository } from "@/lib/db";
import { getTenant } from "@/lib/tenants";
import { DUMMY_SCRYPT_HASH, verifyPin } from "@/lib/passwordHash";
import { hashSessionId, issueTrainerSession, parseTrainerSession } from "@/lib/session";
import { getStaffSession, type StaffSession } from "@/lib/staffAuth";
import { LEGACY_TRAINER_PERMISSIONS } from "@/lib/staffPermissions";

// Restricted staff role. It can view member profiles and occupancy (and record
// a desk check-in/out), but every admin route requires the separate admin
// cookie, so it cannot change members, pricing, config or announcements.
export async function trainerCredentialsConfigured(tenantId: string): Promise<boolean> {
  const tenant = await getTenant(tenantId);
  return Boolean(tenant?.trainerPasswordHash);
}

export async function verifyTrainerPassword(tenantId: string, password: string): Promise<boolean> {
  const tenant = await getTenant(tenantId);
  if (!tenant?.trainerPasswordHash) {
    await verifyPin(password, DUMMY_SCRYPT_HASH);
    return false;
  }
  return verifyPin(password, tenant.trainerPasswordHash);
}

export async function buildTrainerSessionCookie(tenantId: string): Promise<string | null> {
  const passwordHash = (await getTenant(tenantId))?.trainerPasswordHash;
  if (!passwordHash) return null;

  const issued = issueTrainerSession(tenantId, passwordHash);
  if (!issued) return null;

  const persisted = await getRepository(tenantId).createStaffSession(
    {
      id: hashSessionId(issued.sessionId),
      actorKey: "legacy:trainer",
      role: "trainer",
      expiresAt: issued.expiresAt,
    }
  );
  if (!persisted) return null;

  return buildSessionCookie(TRAINER_COOKIE, issued.token);
}

export async function isLegacyTrainerRequest(req: NextRequest, tenantId: string): Promise<boolean> {
  const passwordHash = (await getTenant(tenantId))?.trainerPasswordHash;
  if (!passwordHash) return false;

  const details = parseTrainerSession(req.cookies.get(TRAINER_COOKIE)?.value, tenantId, passwordHash);
  if (!details) return false;

  const sessionRow = await getRepository(tenantId).getStaffSessionRow(hashSessionId(details.sessionId));
  return Boolean(
    sessionRow &&
      sessionRow.revoked_at === null &&
      sessionRow.actor_key === "legacy:trainer" &&
      sessionRow.expires_at > Date.now()
  );
}

export async function revokeTrainerSession(req: NextRequest, tenantId: string): Promise<boolean> {
  const passwordHash = (await getTenant(tenantId))?.trainerPasswordHash;
  if (!passwordHash) return false;

  const details = parseTrainerSession(req.cookies.get(TRAINER_COOKIE)?.value, tenantId, passwordHash);
  if (!details) return false;

  return getRepository(tenantId).revokeStaffSession(hashSessionId(details.sessionId), Date.now());
}

// Legacy shared TRAINER_PASSWORD accounts keep the original capabilities.
export function legacyTrainerSession(): StaffSession {
  return {
    id: "legacy-trainer",
    name: "Κοινός λογαριασμός προσωπικού",
    email: "",
    role: "trainer",
    permissions: [...LEGACY_TRAINER_PERMISSIONS],
    legacy: true,
  };
}

// Used by /trainer: staff trainer account first, then the legacy cookie.
export async function getTrainerAccess(
  req: NextRequest,
  tenantId: string
): Promise<StaffSession | null> {
  const staff = await getStaffSession(req, tenantId);
  if (staff?.role === "trainer") return staff;
  if (await isLegacyTrainerRequest(req, tenantId)) return legacyTrainerSession();
  return null;
}
