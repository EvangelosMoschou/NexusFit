import { randomUUID } from "node:crypto";
import { Repository } from "../repository";
import { MemberNotification, MemberNotificationInput } from "../types";
import { createTenantDb, toIso, toIsoOrNull, type PgPool, type TenantDb } from "./client";
import { createConfigRepository } from "./configPg";
import { createFloorPlanRepository } from "./floorPlanPg";
import { createMediaRepository } from "./mediaPg";

// The content surface of the Postgres repository: gym configuration, floor plan,
// media library and the member notification feed — plus the factory that binds
// all four to one tenant.
//
// ## Why notifications live in this file
//
// They are the one part of the content surface with no database shape of their
// own beyond a single table: an append-mostly feed scoped to one member. Keeping
// them beside the composition factory (rather than adding a fifth module) keeps
// the surface's entry point obvious: `createContentRepository(pool, tenantId)`
// returns exactly this lane's slice of the 72-method interface.
//
// ## Idempotent generation
//
// The schema carries `UNIQUE (member_id, dedupe_key)`, so generation uses
// `INSERT ... ON CONFLICT DO NOTHING` and reports whether a row was CREATED —
// the same boolean SQLite's `INSERT OR IGNORE` + `changes > 0` produced, and the
// caller's signal for "send the email" versus "already sent".
//
// ## Timestamps
//
// Stamped by the APPLICATION (`new Date()`, per insert), not by `now()`. In
// Postgres `now()` is the TRANSACTION timestamp, so two notifications created in
// one transaction would share a `created_at` and the feed's `ORDER BY created_at
// DESC` would have no defined order between them. SQLite read the clock per
// insert and never had that ambiguity; reading it per insert preserves the
// ordering property rather than merely the column value.

interface NotificationRow {
  id: string;
  member_id: string;
  type: string;
  title: string;
  body: string;
  dedupe_key: string | null;
  read_at: unknown;
  created_at: unknown;
}

/** Maps a row to the interface shape, normalising timestamps and nulls. */
function toNotification(row: NotificationRow): MemberNotification {
  return {
    id: String(row.id),
    member_id: String(row.member_id),
    type: String(row.type),
    title: String(row.title),
    body: String(row.body),
    // The column is nullable in Postgres (it was NOT NULL in SQLite) while the
    // interface declares a string, so a null becomes "", not the text "null".
    dedupe_key:
      row.dedupe_key === null || row.dedupe_key === undefined ? "" : String(row.dedupe_key),
    read_at: toIsoOrNull(row.read_at),
    created_at: toIso(row.created_at),
  };
}

/**
 * The SQLite limit clamp, reproduced exactly: a non-finite limit falls back to
 * 50, and the result is clamped to 1..100. A limit of 0 would otherwise return
 * nothing where SQLite returned one row.
 */
export function clampNotificationLimit(limit: number): number {
  return Math.min(100, Math.max(1, Number.isFinite(limit) ? limit : 50));
}

/** Builds the notification-feed methods bound to one tenant. */
export function createNotificationRepository(
  run: TenantDb["run"]
): Pick<
  Repository,
  | "ensureMemberNotification"
  | "listMemberNotifications"
  | "getUnreadNotificationCount"
  | "markMemberNotificationRead"
  | "markAllMemberNotificationsRead"
> {
  /**
   * Creates the notification unless one with the same dedupe key exists.
   *
   * Returns `true` only when a row was created; `false` on a duplicate (the
   * caller's "already notified" signal) and on any failure.
   */
  async function ensureMemberNotification(
    memberId: string,
    input: MemberNotificationInput
  ): Promise<boolean> {
    try {
      const created = await run(async (client) => {
        const result = await client.query(
          `INSERT INTO member_notifications
             (id, tenant_id, member_id, type, title, body, dedupe_key, read_at, created_at)
           VALUES (
             $1,
             current_setting('app.tenant_id', true),
             $2, $3, $4, $5, $6, NULL, $7
           )
           ON CONFLICT (member_id, dedupe_key) DO NOTHING`,
          [
            `notification-${randomUUID()}`,
            memberId,
            input.type,
            input.title,
            input.body,
            input.dedupeKey,
            new Date(),
          ]
        );
        return result.rowCount ?? 0;
      });
      return created > 0;
    } catch (err) {
      console.error("[postgres] ensureMemberNotification failed:", err);
      return false;
    }
  }

  /** The member's feed, newest first, at most `limit` entries. */
  async function listMemberNotifications(
    memberId: string,
    limit: number = 50
  ): Promise<MemberNotification[]> {
    try {
      const safeLimit = clampNotificationLimit(limit);
      const rows = await run(async (client) => {
        const result = await client.query<NotificationRow>(
          `SELECT id, member_id, type, title, body, dedupe_key, read_at, created_at
             FROM member_notifications
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND member_id = $1
            ORDER BY created_at DESC
            LIMIT $2`,
          [memberId, safeLimit]
        );
        return result.rows;
      });
      return rows.map(toNotification);
    } catch (err) {
      console.error("[postgres] listMemberNotifications failed:", err);
      return [];
    }
  }

  /** How many of the member's notifications are unread. */
  async function getUnreadNotificationCount(memberId: string): Promise<number> {
    try {
      const count = await run(async (client) => {
        const result = await client.query<{ c: unknown }>(
          `SELECT COUNT(*) AS c
             FROM member_notifications
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND member_id = $1
              AND read_at IS NULL`,
          [memberId]
        );
        return Number(result.rows[0]?.c ?? 0);
      });
      return Number.isFinite(count) ? count : 0;
    } catch (err) {
      console.error("[postgres] getUnreadNotificationCount failed:", err);
      return 0;
    }
  }

  /**
   * Marks ONE notification read.
   *
   * Returns whether anything changed, so an already-read notification — or one
   * belonging to another member — reports `false`, exactly like SQLite's
   * `changes > 0`.
   */
  async function markMemberNotificationRead(
    memberId: string,
    notificationId: string
  ): Promise<boolean> {
    try {
      const updated = await run(async (client) => {
        const result = await client.query(
          `UPDATE member_notifications
              SET read_at = $1
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND id = $2
              AND member_id = $3
              AND read_at IS NULL`,
          [new Date(), notificationId, memberId]
        );
        return result.rowCount ?? 0;
      });
      return updated > 0;
    } catch (err) {
      console.error("[postgres] markMemberNotificationRead failed:", err);
      return false;
    }
  }

  /** Marks every unread notification read, returning how many changed. */
  async function markAllMemberNotificationsRead(memberId: string): Promise<number> {
    try {
      return await run(async (client) => {
        const result = await client.query(
          `UPDATE member_notifications
              SET read_at = $1
            WHERE tenant_id = current_setting('app.tenant_id', true)
              AND member_id = $2
              AND read_at IS NULL`,
          [new Date(), memberId]
        );
        return result.rowCount ?? 0;
      });
    } catch (err) {
      console.error("[postgres] markAllMemberNotificationsRead failed:", err);
      return 0;
    }
  }

  return {
    ensureMemberNotification,
    listMemberNotifications,
    getUnreadNotificationCount,
    markMemberNotificationRead,
    markAllMemberNotificationsRead,
  };
}

/** This lane's slice of the `Repository` interface. */
export type ContentRepository = Pick<
  Repository,
  | "getGymConfig"
  | "updateGymConfig"
  | "getFloorPlanPayload"
  | "saveFloorPlanPayload"
  | "deleteFloorPlan"
  | "listMedia"
  | "getMedia"
  | "saveMedia"
  | "deleteMedia"
  | "ensureMemberNotification"
  | "listMemberNotifications"
  | "getUnreadNotificationCount"
  | "markMemberNotificationRead"
  | "markAllMemberNotificationsRead"
>;

/**
 * Binds the whole content surface to one tenant.
 *
 * `createTenantDb` captures `tenantId` once, so no method can forget to scope its
 * transaction — the failure mode that would silently leak across gyms. The four
 * factories share that single bound runner, so every method opens exactly one
 * tenant-scoped transaction and releases its connection even when it throws.
 *
 * The integration lane spreads this object into the composite
 * `PostgresRepository`; it deliberately returns a `Pick<Repository, …>` so a
 * signature drift here is a compile error there.
 */
export function createContentRepository(pool: PgPool, tenantId: string): ContentRepository {
  const run = createTenantDb(pool, tenantId).run;

  return {
    ...createConfigRepository(run),
    ...createFloorPlanRepository(run),
    ...createMediaRepository(run),
    ...createNotificationRepository(run),
  };
}
