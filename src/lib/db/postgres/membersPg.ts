import type { GeneratedWorkoutPlan } from "@/types";
import type { MemberExport, MemberInput, Repository } from "../repository";
import type {
  DbAdminMember,
  DbMemberSession,
  ExerciseLogInput,
  ExerciseLogRow,
  MemberAccess,
  MemberSession,
  DbMemberAvatar,
  MemberAvatarMeta,
  MemberSessionInput,
  MemberUpdateInput,
  MemberUpdateResult,
} from "../types";
import type { TenantDb } from "./client";
import { toEpochMs, toEpochMsOrNull, toIso, toIsoOrNull } from "./client";

/**
 * Members, identity, server-side sessions, exercise logs and saved plans.
 *
 * Ported from `src/lib/db/members.ts` and `src/lib/db/memberSessions.ts`, which
 * remain the specification: the return shapes, the null-versus-false answers and
 * the cascade behaviour are all copied deliberately, because callers already
 * depend on them.
 *
 * Two things differ from SQLite and are worth knowing when reading this file:
 *
 * 1. **Time is real.** SQLite stored ISO-8601 strings and compared them as text,
 *    which worked only because ISO-8601 sorts lexicographically. Here the columns
 *    are TIMESTAMPTZ, so windows are computed with interval arithmetic.
 *
 * 2. **Uniqueness is per tenant.** In SQLite each gym had its own database file,
 *    so `member_code` and `email` were globally unique. Two gyms may now both
 *    have an `NX-1000`, so conflicts are scoped by `tenant_id` — and the RLS
 *    policy already guarantees a caller cannot see another tenant's rows to
 *    collide with.
 */

type MemberRow = {
  id: string;
  member_code: string;
  full_name: string;
  email: string;
  pin_code: string;
  tier_name: string;
  has_ai_access: boolean;
  subscription_status: string;
  expires_at: string | Date;
  created_at: string | Date;
};

/** The public projection: never carries `pin_code`. */
const ADMIN_COLUMNS = `id, member_code, full_name, email, tier_name,
  has_ai_access, subscription_status, expires_at, created_at`;

function rowToAdminMember(row: MemberRow): DbAdminMember {
  return {
    id: row.id,
    member_code: row.member_code,
    full_name: row.full_name,
    email: row.email,
    tier_name: row.tier_name,
    // The interface was written against SQLite, which had no BOOLEAN type and
    // stored 0/1. Callers compare `=== 1`, so the number is what they expect and
    // changing it here would be a silent contract change.
    has_ai_access: row.has_ai_access ? 1 : 0,
    subscription_status: row.subscription_status,
    expires_at: toIso(row.expires_at),
    created_at: toIso(row.created_at),
  } as DbAdminMember;
}

/** Runs an operation, logging and returning `fallback` on any failure. */
async function safe<T>(name: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[postgres] ${name} failed:`, err);
    return fallback;
  }
}

export function createMembersPg(
  db: TenantDb
): Pick<
  Repository,
  | "listMembers"
  | "saveMember"
  | "updateMember"
  | "deleteMember"
  | "eraseMember"
  | "exportMember"
  | "getMemberAccess"
  | "authenticateMember"
  | "getMemberById"
  | "createMemberSession"
  | "getMemberSession"
  | "touchMemberSession"
  | "revokeMemberSession"
  | "revokeAllMemberSessions"
  | "listMemberSessions"
  | "listMemberSessionHistory"
  | "enforceMemberSessionLimit"
  | "purgeMemberSessions"
  | "purgeStaffSessions"
  | "listExerciseLogs"
  | "saveExerciseLog"
  | "saveWorkoutPlan"
  | "setMemberAvatar"
  | "getMemberAvatar"
  | "getMemberAvatarMeta"
  | "deleteMemberAvatar"
> {
  /**
   * Re-reads a member inside the same transaction, so the write and the read
   * that decides whether to revoke sessions cannot see different rows.
   */
  async function findMemberByCodeOrId(
    tx: { query<R>(text: string, params?: readonly unknown[]): Promise<{ rows: R[] }> },
    memberCode: string,
    id?: string
  ): Promise<{ id: string; pin_code: string } | null> {
    const result = await tx.query<{ id: string; pin_code: string }>(
      `SELECT id, pin_code FROM members WHERE member_code = $1 OR id = $2 LIMIT 1`,
      [memberCode, id ?? ""]
    );
    return result.rows[0] ?? null;
  }

  return {
    async listMembers() {
      return safe("listMembers", [] as DbAdminMember[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<MemberRow>(
            `SELECT ${ADMIN_COLUMNS} FROM members ORDER BY created_at DESC`
          );
          return rows.rows.map(rowToAdminMember);
        })
      );
    },

    async saveMember(member: MemberInput) {
      // Validation lives here rather than only in the route because the SQLite
      // version validated at this layer, and callers rely on a `false` rather
      // than an exception for a malformed payload.
      const fullName = String(member.fullName ?? "").trim();
      const memberCode = String(member.memberCode ?? "").trim();
      const email = String(member.email ?? "").trim();
      const pinCode = String(member.pinCode ?? "").trim();

      if (fullName.length < 2 || fullName.length > 80) return false;
      if (memberCode.length < 3) return false;
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return false;
      if (!/^\d{4,8}$/.test(pinCode)) return false;

      return safe("saveMember", false, () =>
        db.run(async (tx) => {
          const { hashPin, verifyPin } = await import("@/lib/passwordHash");
          const normalisedCode = memberCode.toUpperCase();
          const memberId = member.id || `mem-${Date.now()}`;

          const existing = await findMemberByCodeOrId(tx, normalisedCode, member.id);

          // ON CONFLICT is scoped to (tenant_id, member_code): the same code in
          // another gym is a different member, which was impossible to express
          // when each gym had its own file.
          await tx.query(
            `INSERT INTO members
               (id, tenant_id, member_code, full_name, email, pin_code, tier_name,
                has_ai_access, subscription_status, expires_at, created_at)
             VALUES
               ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5, $6, $7, $8, $9, now())
             ON CONFLICT (tenant_id, member_code) DO UPDATE SET
               full_name = excluded.full_name,
               email = excluded.email,
               pin_code = excluded.pin_code,
               tier_name = excluded.tier_name,
               has_ai_access = excluded.has_ai_access,
               subscription_status = excluded.subscription_status,
               expires_at = excluded.expires_at`,
            [
              memberId,
              normalisedCode,
              fullName,
              email.toLowerCase(),
              await hashPin(pinCode),
              String(member.tierName ?? "").trim(),
              Boolean(member.hasAIAccess),
              member.subscriptionStatus,
              member.expiresAt,
            ]
          );

          // A PIN change must invalidate every outstanding session, including one
          // attached to a stolen cookie. Other profile edits leave them alone.
          if (existing && !(await verifyPin(pinCode, existing.pin_code))) {
            const actual = await tx.query<{ id: string }>(
              `SELECT id FROM members WHERE member_code = $1`,
              [normalisedCode]
            );
            if (actual.rows[0]) {
              await tx.query(
                `UPDATE member_sessions SET revoked_at = now()
                  WHERE member_id = $1 AND revoked_at IS NULL`,
                [actual.rows[0].id]
              );
            }
          }
          return true;
        })
      );
    },

    async updateMember(id: string, patch: MemberUpdateInput) {
      if (!id || !id.trim()) {
        return { ok: false, code: "validation", error: "Λείπει το αναγνωριστικό μέλους." };
      }
      return safe(
        "updateMember",
        {
          ok: false,
          code: "validation",
          error: "Αποτυχία ενημέρωσης μέλους.",
        } as MemberUpdateResult,
        () =>
          db.run(async (tx) => {
            const current = await tx.query<{ id: string; pin_code: string }>(
              `SELECT id, pin_code FROM members WHERE id = $1`,
              [id]
            );
            if (!current.rows[0]) {
              return { ok: false, code: "not_found", error: "Το μέλος δεν βρέθηκε." };
            }

            const { hashPin, verifyPin } = await import("@/lib/passwordHash");
            const sets: string[] = [];
            const values: unknown[] = [];

            const assign = (column: string, value: unknown) => {
              values.push(value);
              sets.push(`${column} = $${values.length}`);
            };

            if (patch.fullName !== undefined) assign("full_name", String(patch.fullName).trim());
            if (patch.email !== undefined)
              assign("email", String(patch.email).trim().toLowerCase());
            if (patch.tierName !== undefined) assign("tier_name", String(patch.tierName).trim());
            if (patch.hasAIAccess !== undefined)
              assign("has_ai_access", Boolean(patch.hasAIAccess));
            if (patch.subscriptionStatus !== undefined) {
              assign("subscription_status", patch.subscriptionStatus);
            }
            if (patch.expiresAt !== undefined) assign("expires_at", patch.expiresAt);

            let pinChanged = false;
            if (patch.pinCode !== undefined) {
              assign("pin_code", await hashPin(String(patch.pinCode).trim()));
              pinChanged = !(await verifyPin(
                String(patch.pinCode).trim(),
                current.rows[0].pin_code
              ));
            }

            if (sets.length > 0) {
              values.push(id);
              await tx.query(
                `UPDATE members SET ${sets.join(", ")} WHERE id = $${values.length}`,
                values
              );
            }

            // Same rule as saveMember: only a real PIN change revokes sessions.
            if (pinChanged) {
              await tx.query(
                `UPDATE member_sessions SET revoked_at = now()
                WHERE member_id = $1 AND revoked_at IS NULL`,
                [id]
              );
            }
            return { ok: true } as MemberUpdateResult;
          })
      );
    },

    async deleteMember(id: string) {
      // The schema cascades plans, visits, logs and sessions, so one delete is
      // enough — the same guarantee SQLite got from ON DELETE CASCADE.
      return safe("deleteMember", false, () =>
        db.run(async (tx) => {
          await tx.query(`DELETE FROM members WHERE id = $1`, [id]);
          return true;
        })
      );
    },

    async eraseMember(id: string) {
      return safe("eraseMember", false, () =>
        db.run(async (tx) => {
          const member = await tx.query<{ email: string }>(
            `SELECT email FROM members WHERE id = $1`,
            [id]
          );
          const email = member.rows[0]?.email;
          if (!email) return false;

          // GDPR erasure also removes lead inquiries sharing the address, which
          // are not cascaded by a foreign key.
          await tx.query(`DELETE FROM lead_inquiries WHERE lower(email) = lower($1)`, [email]);
          await tx.query(`DELETE FROM members WHERE id = $1`, [id]);
          return true;
        })
      );
    },

    async exportMember(id: string) {
      return safe("exportMember", { member: null, plans: [] } as MemberExport, () =>
        db.run(async (tx) => {
          const rows = await tx.query<MemberRow>(
            `SELECT ${ADMIN_COLUMNS} FROM members WHERE id = $1`,
            [id]
          );
          const member = rows.rows[0] ? rowToAdminMember(rows.rows[0]) : null;
          if (!member) return { member: null, plans: [] };

          // plan_json is JSONB, so the driver already hands back an object; the
          // SQLite version had to JSON.parse a string. Tolerate both, because a
          // driver configured with a JSONB parser could still give text.
          const plans = await tx.query<{ plan_json: unknown }>(
            `SELECT plan_json FROM workout_plans WHERE member_id = $1 ORDER BY created_at DESC`,
            [id]
          );
          const parsed = plans.rows
            .map((row) => {
              if (typeof row.plan_json === "string") {
                try {
                  return JSON.parse(row.plan_json) as GeneratedWorkoutPlan;
                } catch (err) {
                  console.error("[postgres] exportMember parse failed:", err);
                  return null;
                }
              }
              return (row.plan_json ?? null) as GeneratedWorkoutPlan | null;
            })
            .filter((plan): plan is GeneratedWorkoutPlan => Boolean(plan));

          return { member, plans: parsed } as MemberExport;
        })
      );
    },

    async getMemberAccess(id: string) {
      return safe("getMemberAccess", null as MemberAccess | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<MemberAccess>(
            `SELECT id, member_code, full_name, subscription_status, expires_at, has_ai_access
               FROM members WHERE id = $1`,
            [id]
          );
          const row = rows.rows[0];
          if (!row) return null;
          return {
            ...row,
            expires_at: toIso(row.expires_at),
          } as MemberAccess;
        })
      );
    },

    async authenticateMember(identifier: string, pin: string) {
      return safe("authenticateMember", null as MemberSession | null, () =>
        db.run(async (tx) => {
          const { verifyPin } = await import("@/lib/passwordHash");
          const trimmed = String(identifier ?? "").trim();
          if (!trimmed) return null;

          // Login accepts a member code OR an email, as it did under SQLite.
          //
          // Two parameters, not one: member codes are stored upper-cased, while
          // emails are stored lower-cased. Passing one upper-cased value to both
          // comparisons made an email login impossible — the code branch matched
          // and the email branch compared lower(email) against an upper-cased
          // string, so it never could.
          const rows = await tx.query<MemberRow>(
            `SELECT ${ADMIN_COLUMNS}, pin_code FROM members
              WHERE member_code = $1 OR lower(email) = $2 LIMIT 1`,
            [trimmed.toUpperCase(), trimmed.toLowerCase()]
          );
          const row = rows.rows[0];
          if (!row) return null;
          if (!(await verifyPin(String(pin ?? ""), row.pin_code))) return null;

          const member = rowToAdminMember(row);
          return {
            id: member.id,
            memberCode: member.member_code,
            fullName: member.full_name,
            email: member.email,
            joinedAt: member.created_at,
            subscription: {
              tier: member.has_ai_access === 1 ? "all_inclusive_ai" : "standard",
              tierName: member.tier_name,
              status: member.subscription_status as MemberSession["subscription"]["status"],
              expiresAt: member.expires_at,
              autoRenew: false,
              hasAIAccess: member.has_ai_access === 1,
            },
          } as MemberSession;
        })
      );
    },

    async getMemberById(memberId: string) {
      return safe("getMemberById", null as MemberSession | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<MemberRow>(
            `SELECT ${ADMIN_COLUMNS} FROM members WHERE id = $1`,
            [memberId]
          );
          const row = rows.rows[0];
          if (!row) return null;
          const member = rowToAdminMember(row);
          return {
            id: member.id,
            memberCode: member.member_code,
            fullName: member.full_name,
            email: member.email,
            joinedAt: member.created_at,
            subscription: {
              tier: member.has_ai_access === 1 ? "all_inclusive_ai" : "standard",
              tierName: member.tier_name,
              status: member.subscription_status as MemberSession["subscription"]["status"],
              expiresAt: member.expires_at,
              autoRenew: false,
              hasAIAccess: member.has_ai_access === 1,
            },
          } as MemberSession;
        })
      );
    },

    // ---------------------------------------------------------------------
    // Server-side member sessions
    // ---------------------------------------------------------------------

    async createMemberSession(input: MemberSessionInput) {
      return safe("createMemberSession", false, () =>
        db.run(async (tx) => {
          await tx.query(
            `INSERT INTO member_sessions
               (tenant_id, session_id_hash, member_id, created_at, last_seen_at,
                expires_at, revoked_at, ip, user_agent)
             VALUES
               (current_setting('app.tenant_id', true), $1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              input.sessionIdHash,
              input.memberId,
              new Date(input.createdAt),
              new Date(input.lastSeenAt),
              new Date(input.expiresAt),
              null,
              input.ip ?? null,
              input.userAgent ?? null,
            ]
          );
          return true;
        })
      );
    },

    async getMemberSession(sessionIdHash: string) {
      return safe("getMemberSession", null as DbMemberSession | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT session_id_hash, member_id, created_at, last_seen_at, expires_at,
                    revoked_at, ip, user_agent
               FROM member_sessions WHERE session_id_hash = $1`,
            [sessionIdHash]
          );
          const row = rows.rows[0];
          if (!row) return null;
          return {
            session_id_hash: String(row.session_id_hash),
            member_id: String(row.member_id),
            created_at: toEpochMs(row.created_at),
            last_seen_at: toEpochMs(row.last_seen_at),
            expires_at: toEpochMs(row.expires_at),
            revoked_at: toEpochMsOrNull(row.revoked_at),
            ip: (row.ip as string | null) ?? null,
            user_agent: (row.user_agent as string | null) ?? null,
          } as unknown as DbMemberSession;
        })
      );
    },

    async touchMemberSession(sessionIdHash: string, lastSeenAt: number) {
      return safe("touchMemberSession", false, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `UPDATE member_sessions SET last_seen_at = $2
              WHERE session_id_hash = $1 AND revoked_at IS NULL`,
            [sessionIdHash, new Date(lastSeenAt)]
          );
          return (result.rowCount ?? 0) > 0;
        })
      );
    },

    async revokeMemberSession(sessionIdHash: string, memberId: string, revokedAt: number) {
      return safe("revokeMemberSession", false, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `UPDATE member_sessions SET revoked_at = $3
              WHERE session_id_hash = $1 AND member_id = $2 AND revoked_at IS NULL`,
            [sessionIdHash, memberId, new Date(revokedAt)]
          );
          return (result.rowCount ?? 0) > 0;
        })
      );
    },

    async revokeAllMemberSessions(
      memberId: string,
      revokedAt: number,
      exceptSessionIdHash?: string
    ) {
      return safe("revokeAllMemberSessions", 0, () =>
        db.run(async (tx) => {
          // `exceptSessionIdHash` keeps the calling device signed in while every
          // other device is dropped — that is the "log out everywhere else"
          // button in the member portal.
          const result = await tx.query(
            `UPDATE member_sessions SET revoked_at = $2
              WHERE member_id = $1 AND revoked_at IS NULL
                AND ($3::text IS NULL OR session_id_hash <> $3)`,
            [memberId, new Date(revokedAt), exceptSessionIdHash ?? null]
          );
          return result.rowCount ?? 0;
        })
      );
    },

    async listMemberSessions(memberId: string, activeSince: number, now: number) {
      return safe("listMemberSessions", [] as DbMemberSession[], () =>
        db.run(async (tx) => {
          // All three predicates matter and were all present in the SQLite
          // version: not revoked, not expired, and seen since `activeSince`.
          // Dropping the third would list devices abandoned half an hour ago as
          // if they were live.
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT session_id_hash, member_id, created_at, last_seen_at, expires_at,
                    revoked_at, ip, user_agent
               FROM member_sessions
              WHERE member_id = $1 AND revoked_at IS NULL
                AND expires_at > $2 AND last_seen_at > $3
              ORDER BY last_seen_at DESC`,
            [memberId, new Date(now), new Date(activeSince)]
          );
          return rows.rows.map(
            (row) =>
              ({
                session_id_hash: String(row.session_id_hash),
                member_id: String(row.member_id),
                created_at: toEpochMs(row.created_at),
                last_seen_at: toEpochMs(row.last_seen_at),
                expires_at: toEpochMs(row.expires_at),
                revoked_at: toEpochMsOrNull(row.revoked_at),
                ip: (row.ip as string | null) ?? null,
                user_agent: (row.user_agent as string | null) ?? null,
              }) as unknown as DbMemberSession
          );
        })
      );
    },

    async listMemberSessionHistory(memberId: string, limit = 20) {
      return safe("listMemberSessionHistory", [] as DbMemberSession[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT session_id_hash, member_id, created_at, last_seen_at, expires_at,
                    revoked_at, ip, user_agent
               FROM member_sessions WHERE member_id = $1
              ORDER BY created_at DESC LIMIT $2`,
            [memberId, limit]
          );
          return rows.rows.map(
            (row) =>
              ({
                session_id_hash: String(row.session_id_hash),
                member_id: String(row.member_id),
                created_at: toEpochMs(row.created_at),
                last_seen_at: toEpochMs(row.last_seen_at),
                expires_at: toEpochMs(row.expires_at),
                revoked_at: toEpochMsOrNull(row.revoked_at),
                ip: (row.ip as string | null) ?? null,
                user_agent: (row.user_agent as string | null) ?? null,
              }) as unknown as DbMemberSession
          );
        })
      );
    },

    async enforceMemberSessionLimit(memberId: string, limit: number, now: number) {
      return safe("enforceMemberSessionLimit", 0, () =>
        db.run(async (tx) => {
          // Keep the newest `limit` live sessions and revoke the rest. Done in
          // one statement so two concurrent logins cannot both decide they are
          // under the cap and leave one too many active.
          const result = await tx.query(
            `UPDATE member_sessions SET revoked_at = $3
              WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > $2
                AND session_id_hash NOT IN (
                  SELECT session_id_hash FROM member_sessions
                   WHERE member_id = $1 AND revoked_at IS NULL AND expires_at > $2
                   ORDER BY created_at DESC LIMIT $4
                )`,
            [memberId, new Date(now), new Date(now), limit]
          );
          return result.rowCount ?? 0;
        })
      );
    },

    async purgeMemberSessions(now: number) {
      return safe("purgeMemberSessions", 0, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `DELETE FROM member_sessions
              WHERE expires_at <= $1 OR revoked_at IS NOT NULL`,
            [new Date(now)]
          );
          return result.rowCount ?? 0;
        })
      );
    },

    async purgeStaffSessions(now: number) {
      return safe("purgeStaffSessions", 0, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `DELETE FROM staff_sessions WHERE expires_at <= $1 OR revoked_at IS NOT NULL`,
            [new Date(now)]
          );
          return result.rowCount ?? 0;
        })
      );
    },

    // ---------------------------------------------------------------------
    // Exercise logs and saved plans
    // ---------------------------------------------------------------------

    async listExerciseLogs(memberId: string, limit = 50) {
      return safe("listExerciseLogs", [] as ExerciseLogRow[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT id, member_id, exercise_name, weight_kg, reps, logged_at
               FROM exercise_logs WHERE member_id = $1
              ORDER BY logged_at DESC LIMIT $2`,
            [memberId, limit]
          );
          return rows.rows.map((row) => ({
            id: String(row.id),
            member_id: String(row.member_id),
            exercise_name: String(row.exercise_name),
            // NUMERIC comes back as a string from some drivers; the interface
            // promises a number.
            weight_kg: Number(row.weight_kg),
            reps: Number(row.reps),
            logged_at: toIso(row.logged_at),
          })) as unknown as ExerciseLogRow[];
        })
      );
    },

    async saveExerciseLog(memberId: string, input: ExerciseLogInput) {
      return safe("saveExerciseLog", null as ExerciseLogRow | null, () =>
        db.run(async (tx) => {
          const id = `log-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
          const loggedAt = input.loggedAt ? new Date(input.loggedAt) : new Date();
          const rows = await tx.query<Record<string, unknown>>(
            `INSERT INTO exercise_logs
               (id, tenant_id, member_id, exercise_name, weight_kg, reps, logged_at)
             VALUES
               ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5, $6)
             RETURNING id, member_id, exercise_name, weight_kg, reps, logged_at`,
            [
              id,
              memberId,
              String(input.exerciseName).trim(),
              Number(input.weightKg),
              Math.trunc(Number(input.reps)),
              loggedAt,
            ]
          );
          const row = rows.rows[0];
          if (!row) return null;
          return {
            id: String(row.id),
            member_id: String(row.member_id),
            exercise_name: String(row.exercise_name),
            weight_kg: Number(row.weight_kg),
            reps: Number(row.reps),
            logged_at: toIso(row.logged_at),
          } as unknown as ExerciseLogRow;
        })
      );
    },

    async saveWorkoutPlan(memberId: string, plan: GeneratedWorkoutPlan) {
      return safe("saveWorkoutPlan", false, () =>
        db.run(async (tx) => {
          await tx.query(
            `INSERT INTO workout_plans (id, tenant_id, member_id, plan_json, created_at)
             VALUES ($1, current_setting('app.tenant_id', true), $2, $3::jsonb, now())`,
            [plan.id || `plan-${Date.now()}`, memberId, JSON.stringify(plan)]
          );
          return true;
        })
      );
    },
    async setMemberAvatar(input) {
      // Upsert: a member has exactly one picture, so re-uploading replaces it
      // rather than accumulating history. `updated_at` moves so a client can
      // bust its cache without fetching the bytes.
      return safe("setMemberAvatar", false, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `INSERT INTO member_avatars
               (member_id, tenant_id, data, mime_type, width, height, size_bytes)
             VALUES ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5, $6)
             ON CONFLICT (member_id) DO UPDATE SET
               data = excluded.data,
               mime_type = excluded.mime_type,
               width = excluded.width,
               height = excluded.height,
               size_bytes = excluded.size_bytes,
               updated_at = now()`,
            [input.memberId, input.data, input.mimeType, input.width, input.height, input.sizeBytes]
          );
          return (result.rowCount ?? 0) > 0;
        })
      );
    },

    async getMemberAvatar(memberId) {
      // The one read that returns bytes. Deliberately a separate method from
      // `getMemberAvatarMeta` so no list path can call the expensive one by
      // accident.
      return safe("getMemberAvatar", null as DbMemberAvatar | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT member_id, data, mime_type, width, height, size_bytes, updated_at
               FROM member_avatars WHERE member_id = $1`,
            [memberId]
          );
          const row = rows.rows[0];
          if (!row) return null;
          return {
            member_id: String(row.member_id),
            // `pg` hands BYTEA back as a Buffer already; a driver that returns
            // hex or an array needs normalising, and this keeps both working.
            data: Buffer.isBuffer(row.data) ? row.data : Buffer.from(row.data as never),
            mime_type: String(row.mime_type),
            width: Number(row.width),
            height: Number(row.height),
            size_bytes: Number(row.size_bytes),
            updated_at: row.updated_at as string | Date,
          } satisfies DbMemberAvatar;
        })
      );
    },

    async getMemberAvatarMeta(memberId) {
      return safe("getMemberAvatarMeta", null as MemberAvatarMeta | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT member_id, mime_type, width, height, size_bytes, updated_at
               FROM member_avatars WHERE member_id = $1`,
            [memberId]
          );
          const row = rows.rows[0];
          if (!row) return null;
          return {
            member_id: String(row.member_id),
            mime_type: String(row.mime_type),
            width: Number(row.width),
            height: Number(row.height),
            size_bytes: Number(row.size_bytes),
            updated_at: row.updated_at as string | Date,
          } satisfies MemberAvatarMeta;
        })
      );
    },

    async deleteMemberAvatar(memberId) {
      return safe("deleteMemberAvatar", false, () =>
        db.run(async (tx) => {
          const result = await tx.query(`DELETE FROM member_avatars WHERE member_id = $1`, [
            memberId,
          ]);
          return (result.rowCount ?? 0) > 0;
        })
      );
    },
  };
}
