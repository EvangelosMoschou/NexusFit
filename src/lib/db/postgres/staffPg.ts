import { randomUUID } from "node:crypto";
import { hashPin } from "@/lib/passwordHash";
import type { Repository } from "../repository";
import type { DbStaffAccount, DbStaffSession, StaffAccount, StaffRole } from "../types";
import { toEpochMs, toIso, toIsoOrNull, type PgQueryable, type TenantDb } from "./client";

// Named staff accounts (admin/trainer), against Postgres.
//
// `staff.ts` is the specification. The interesting differences are all in the
// types the driver returns rather than in the queries:
//
//  - `permissions` is JSONB, so it arrives as an array (not a JSON string) and
//    still has to be filtered down to strings, because a row written by an older
//    client may hold anything;
//  - `active` is a real BOOLEAN, where SQLite stored 1/0 and every reader did
//    `Number(row.active) === 1`;
//  - timestamps are `Date` objects, while `StaffAccount` promises ISO strings -
//    a `Date` handed straight to the admin UI renders as "Thu Nov 26 2026 ...".
//
// Two behaviours are load-bearing and are preserved exactly:
//
//  1. Deactivating an account, changing its password, or deleting it revokes
//     every live staff session. `deleteStaff` also has to do this in the same
//     transaction as the delete: a revoked-in-a-later-request session is a window
//     where a deleted admin still holds access.
//  2. Password hashes never leave this module except through `getStaffById` /
//     `getStaffByEmail`, which the auth layer needs in order to verify a login.

type StaffRepository = Pick<
  Repository,
  | "listStaff"
  | "getStaffById"
  | "getStaffByEmail"
  | "createStaff"
  | "updateStaff"
  | "deleteStaff"
  | "touchStaffLogin"
  | "createStaffSession"
  | "getStaffSessionRow"
  | "revokeStaffSession"
  | "revokeAllStaffSessions"
>;

interface StaffRow {
  id: string;
  name: string;
  email: string;
  role: string;
  password_hash: string;
  permissions: unknown;
  active: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  last_login_at: Date | string | null;
}

const STAFF_COLUMNS =
  "id, name, email, role, password_hash, permissions, active, created_at, updated_at, last_login_at";

/** A row written before the permissions column existed may hold a JSON string. */
function parsePermissions(raw: unknown): string[] {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  return Array.isArray(parsed)
    ? parsed.filter((value): value is string => typeof value === "string")
    : [];
}

/** BOOLEAN from Postgres; tolerant of a text-mode driver returning 't'. */
function parseActive(raw: unknown): boolean {
  return raw === true || raw === "t" || raw === "true" || raw === 1 || raw === "1";
}

function rowToStaffAccount(row: StaffRow): DbStaffAccount {
  return {
    id: String(row.id),
    name: String(row.name),
    email: String(row.email),
    // The column has a CHECK constraint, but the interface has exactly two
    // variants and SQLite coerced anything unknown to "trainer".
    role: (row.role === "admin" ? "admin" : "trainer") as StaffRole,
    permissions: parsePermissions(row.permissions),
    active: parseActive(row.active),
    created_at: toIso(row.created_at),
    updated_at: toIso(row.updated_at),
    last_login_at: toIsoOrNull(row.last_login_at),
    password_hash: String(row.password_hash),
  };
}

/** The projection the admin UI sees: everything except the password hash. */
function toPublicStaffAccount(account: DbStaffAccount): StaffAccount {
  return {
    id: account.id,
    name: account.name,
    email: account.email,
    role: account.role,
    permissions: account.permissions,
    active: account.active,
    created_at: account.created_at,
    updated_at: account.updated_at,
    last_login_at: account.last_login_at,
  };
}

async function safe<T>(name: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[postgres] ${name} failed:`, err);
    return fallback;
  }
}

/**
 * Revokes every live session belonging to a staff actor.
 *
 * `staff.ts` reached for `revokeAllStaffSessions`; the staff-session surface
 * belongs to the identity port, so this one statement lives here instead of
 * importing a sibling file. It is the same query: a session is revoked by
 * stamping `revoked_at`, and sessions already revoked are left untouched so the
 * original revocation time is preserved.
 */
async function revokeStaffSessions(tx: PgQueryable, staffId: string): Promise<number> {
  const result = await tx.query(
    `UPDATE staff_sessions SET revoked_at = now()
      WHERE actor_key = $1 AND revoked_at IS NULL`,
    [`staff:${staffId}`]
  );
  return result.rowCount ?? 0;
}

export function createStaffPg(db: TenantDb): StaffRepository {
  return {
    async listStaff() {
      return safe("listStaff", [] as StaffAccount[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<StaffRow>(
            `SELECT ${STAFF_COLUMNS} FROM staff_accounts
              ORDER BY created_at ASC, id ASC`
          );
          return rows.rows.map((row) => toPublicStaffAccount(rowToStaffAccount(row)));
        })
      );
    },

    async getStaffById(id) {
      return safe("getStaffById", null as DbStaffAccount | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<StaffRow>(
            `SELECT ${STAFF_COLUMNS} FROM staff_accounts WHERE id = $1`,
            [id]
          );
          return rows.rows[0] ? rowToStaffAccount(rows.rows[0]) : null;
        })
      );
    },

    async getStaffByEmail(email) {
      return safe("getStaffByEmail", null as DbStaffAccount | null, () =>
        db.run(async (tx) => {
          // Emails are stored lower-cased on write (createStaff and updateStaff
          // both normalise), so an equality match is the same lookup SQLite did -
          // and it can use the UNIQUE (tenant_id, email) index.
          const normalised = String(email ?? "")
            .trim()
            .toLowerCase();
          const rows = await tx.query<StaffRow>(
            `SELECT ${STAFF_COLUMNS} FROM staff_accounts WHERE email = $1`,
            [normalised]
          );
          return rows.rows[0] ? rowToStaffAccount(rows.rows[0]) : null;
        })
      );
    },

    async createStaff(input) {
      return safe("createStaff", null as StaffAccount | null, async () => {
        // Hashed before the transaction opens: scrypt is deliberately slow, and
        // holding a transaction (and its pool slot) for that long would serialise
        // unrelated work behind a password hash.
        const passwordHash = await hashPin(input.password);
        const id = `staff-${randomUUID()}`;

        return db.run(async (tx) => {
          const rows = await tx.query<StaffRow>(
            `INSERT INTO staff_accounts
               (id, tenant_id, name, email, role, password_hash, permissions, active)
             VALUES ($1, current_setting('app.tenant_id'), $2, $3, $4, $5, $6::jsonb, true)
             RETURNING ${STAFF_COLUMNS}`,
            [
              id,
              input.name.trim(),
              input.email.trim().toLowerCase(),
              input.role,
              passwordHash,
              JSON.stringify(input.permissions ?? []),
            ]
          );
          // A duplicate email is a UNIQUE (tenant_id, email) violation, which
          // bubbles out of db.run and becomes null here - the same answer SQLite
          // gave when the same constraint fired.
          const row = rows.rows[0];
          return row ? toPublicStaffAccount(rowToStaffAccount(row)) : null;
        });
      });
    },

    async updateStaff(id, patch) {
      return safe("updateStaff", null as StaffAccount | null, async () => {
        const passwordHash =
          typeof patch.password === "string" ? await hashPin(patch.password) : null;

        // The revocation decision is part of the contract, not an afterthought:
        // a deactivated account or a rotated password must not keep a live cookie.
        const revoke =
          patch.active === false ||
          (typeof patch.password === "string" && patch.password.length > 0);

        return db.run(async (tx) => {
          const fields: string[] = [];
          const values: unknown[] = [];

          if (typeof patch.name === "string") {
            values.push(patch.name.trim());
            fields.push(`name = $${values.length}`);
          }
          if (typeof patch.email === "string") {
            values.push(patch.email.trim().toLowerCase());
            fields.push(`email = $${values.length}`);
          }
          if (patch.role === "admin" || patch.role === "trainer") {
            values.push(patch.role);
            fields.push(`role = $${values.length}`);
          }
          if (passwordHash !== null) {
            values.push(passwordHash);
            fields.push(`password_hash = $${values.length}`);
          }
          if (Array.isArray(patch.permissions)) {
            values.push(JSON.stringify(patch.permissions));
            fields.push(`permissions = $${values.length}::jsonb`);
          }
          if (typeof patch.active === "boolean") {
            values.push(patch.active);
            fields.push(`active = $${values.length}`);
          }

          // `updated_at` is bumped even for an empty patch, exactly as the SQLite
          // implementation did with its unconditional trailing assignment.
          fields.push("updated_at = now()");
          values.push(id);

          const rows = await tx.query<StaffRow>(
            `UPDATE staff_accounts SET ${fields.join(", ")}
              WHERE id = $${values.length}
              RETURNING ${STAFF_COLUMNS}`,
            values
          );

          const row = rows.rows[0];
          if (!row) return null;
          if (revoke) await revokeStaffSessions(tx, id);
          return toPublicStaffAccount(rowToStaffAccount(row));
        });
      });
    },

    async deleteStaff(id) {
      return safe("deleteStaff", false, () =>
        db.run(async (tx) => {
          const rows = await tx.query<{ id: string }>(
            "DELETE FROM staff_accounts WHERE id = $1 RETURNING id",
            [id]
          );
          if (rows.rows.length === 0) return false;
          // Same transaction as the delete: otherwise there is a window in which
          // the account is gone but its sessions are still valid.
          await revokeStaffSessions(tx, id);
          return true;
        })
      );
    },

    async touchStaffLogin(id) {
      // Returns void: a failure to stamp a login time must not fail the login
      // itself, which is what SQLite's swallow-and-log did.
      await safe("touchStaffLogin", undefined, () =>
        db.run(async (tx) => {
          await tx.query(
            "UPDATE staff_accounts SET last_login_at = now(), updated_at = now() WHERE id = $1",
            [id]
          );
        })
      );
    },
    async createStaffSession(input) {
      // The row is upserted and un-revoked on re-issue: logging in again with the
      // same hashed id must produce a live session, not silently keep an older
      // revoked one. `patient` reuse of an id is what a re-login within the same
      // second looks like.
      if (!input.id || !input.actorKey || !input.role || !Number.isFinite(input.expiresAt)) {
        return false;
      }
      const createdAt = Number.isFinite(input.createdAt) ? Number(input.createdAt) : Date.now();
      return safe("createStaffSession", false, () =>
        db.run(async (tx) => {
          await tx.query(
            `INSERT INTO staff_sessions
               (id, tenant_id, actor_key, role, created_at, expires_at, revoked_at)
             VALUES ($1, current_setting('app.tenant_id', true), $2, $3, $4, $5, NULL)
             ON CONFLICT (id) DO UPDATE SET
               actor_key = excluded.actor_key,
               role = excluded.role,
               created_at = excluded.created_at,
               expires_at = excluded.expires_at,
               revoked_at = NULL`,
            [input.id, input.actorKey, input.role, new Date(createdAt), new Date(input.expiresAt)]
          );
          return true;
        })
      );
    },

    async getStaffSessionRow(id) {
      if (!id) return null;
      return safe("getStaffSessionRow", null as DbStaffSession | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<Record<string, unknown>>(
            `SELECT id, actor_key, role, created_at, expires_at, revoked_at
               FROM staff_sessions WHERE id = $1`,
            [id]
          );
          const row = rows.rows[0];
          if (!row) return null;
          // Epoch milliseconds, because callers compare `expires_at > Date.now()`.
          return {
            id: String(row.id),
            actor_key: String(row.actor_key),
            role: String(row.role),
            created_at: toEpochMs(row.created_at),
            expires_at: toEpochMs(row.expires_at),
            revoked_at: row.revoked_at === null || row.revoked_at === undefined
              ? null
              : toEpochMs(row.revoked_at),
          } as DbStaffSession;
        })
      );
    },

    async revokeStaffSession(id, revokedAt) {
      if (!id) return false;
      return safe("revokeStaffSession", false, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `UPDATE staff_sessions SET revoked_at = $2
              WHERE id = $1 AND revoked_at IS NULL`,
            [id, new Date(revokedAt)]
          );
          return (result.rowCount ?? 0) > 0;
        })
      );
    },

    async revokeAllStaffSessions(actorKey, revokedAt) {
      if (!actorKey) return 0;
      return safe("revokeAllStaffSessions", 0, () =>
        db.run(async (tx) => {
          const result = await tx.query(
            `UPDATE staff_sessions SET revoked_at = $2
              WHERE actor_key = $1 AND revoked_at IS NULL`,
            [actorKey, new Date(revokedAt)]
          );
          return result.rowCount ?? 0;
        })
      );
    },
  };
}
