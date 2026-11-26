import type { Repository } from "../repository";
import type { AuditEntry, AuditFilters, AuditPage } from "../types";
import { int8ToId, toIso, type TenantDb } from "./client";

// Append-only staff/admin action history, against Postgres.
//
// `audit.ts` is the specification; the differences that matter:
//
//  - `audit_log.id` is BIGINT IDENTITY. SQLite used `audit-<uuid>` text, so the
//    interface's `id: string` still holds - the value is just a decimal string
//    now, normalised from pg's string / PGlite's number.
//  - `details` is JSONB and arrives parsed. `actor_legacy` is a real BOOLEAN.
//  - `created_at` is TIMESTAMPTZ, so the `from`/`to` filters are instant
//    comparisons. SQLite compared ISO strings lexicographically, which only
//    worked because every writer produced the same `toISOString()` shape.
//
// PAGING. SQLite ordered by `created_at DESC` alone, and two audit rows written
// in the same millisecond therefore had no defined relative order - with OFFSET
// paging that can show one entry twice and skip another. `id DESC` is appended as
// a tiebreak, which is stable because the identity is monotonic. The audit
// detail columns are also nullable in the Postgres schema (SQLite declared them
// NOT NULL), so a NULL is reported as an empty string rather than the literal
// "null" that `String(null)` would produce.

type AuditRepository = Pick<
  Repository,
  "logAudit" | "listAudit" | "anonymizeStaffAudit" | "purgeAudit"
>;

interface AuditRow {
  id: unknown;
  actor_id: string | null;
  actor_name: string | null;
  actor_email: string | null;
  actor_role: string | null;
  actor_legacy: unknown;
  action: string;
  entity_type: string | null;
  entity_id: string | null;
  details: unknown;
  ip: string | null;
  created_at: Date | string;
}

/** The placeholder the SQLite implementation wrote when a staff account was erased. */
const ERASED_ACTOR_NAME = "Διαγραμμένος λογαριασμός";

const AUDIT_COLUMNS =
  "id, actor_id, actor_name, actor_email, actor_role, actor_legacy, action, " +
  "entity_type, entity_id, details, ip, created_at";

/** JSONB arrives parsed from both drivers; a text-parsing driver is handled too. */
function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Audit rows are evidence; an unreadable details blob must not hide the row.
    }
  }
  return {};
}

function parseBoolean(raw: unknown): boolean {
  return raw === true || raw === "t" || raw === "true" || raw === 1 || raw === "1";
}

function rowToAuditEntry(row: AuditRow): AuditEntry {
  return {
    id: int8ToId(row.id),
    actor_id: row.actor_id ? String(row.actor_id) : null,
    actor_name:
      row.actor_name === null || row.actor_name === undefined ? "" : String(row.actor_name),
    actor_email: row.actor_email ? String(row.actor_email) : null,
    actor_role:
      row.actor_role === null || row.actor_role === undefined ? "" : String(row.actor_role),
    actor_legacy: parseBoolean(row.actor_legacy),
    action: String(row.action),
    entity_type:
      row.entity_type === null || row.entity_type === undefined ? "" : String(row.entity_type),
    entity_id: row.entity_id ? String(row.entity_id) : null,
    details: asRecord(row.details),
    ip: row.ip ? String(row.ip) : null,
    created_at: toIso(row.created_at),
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

/** Clamped the way `listAuditEntries` clamped: 1..200, default 50. */
function limitOf(value: number | undefined): number {
  return Math.min(200, Math.max(1, Number.isFinite(value) ? Number(value) : 50));
}

function offsetOf(value: number | undefined): number {
  return Math.max(0, Number.isFinite(value) ? Number(value) : 0);
}

/** The details default in SQLite was `{}`; JSONB has the same default in the DDL. */
function detailsParam(details: Record<string, unknown> | undefined): string {
  return JSON.stringify(details ?? {});
}

export function createAuditPg(db: TenantDb): AuditRepository {
  return {
    async logAudit(input) {
      return safe("logAudit", false, () =>
        db.run(async (tx) => {
          await tx.query(
            `INSERT INTO audit_log
               (tenant_id, actor_id, actor_name, actor_email, actor_role, actor_legacy,
                action, entity_type, entity_id, details, ip)
             VALUES (current_setting('app.tenant_id'), $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)`,
            [
              input.actorId ?? null,
              input.actorName,
              input.actorEmail ?? null,
              input.actorRole,
              input.actorLegacy ?? false,
              input.action,
              input.entityType,
              input.entityId ?? null,
              detailsParam(input.details),
              input.ip ?? null,
            ]
          );
          return true;
        })
      );
    },

    async listAudit(filters) {
      const applied: AuditFilters = filters ?? {};
      return safe("listAudit", { entries: [], total: 0, limit: 50, offset: 0 } as AuditPage, () =>
        db.run(async (tx) => {
          const limit = limitOf(applied.limit);
          const offset = offsetOf(applied.offset);

          const clauses: string[] = [];
          const params: unknown[] = [];

          // Every filter is optional and the order of the clauses matches the
          // SQLite implementation, so a caller reading both files sees the same
          // query built the same way.
          if (applied.action) {
            params.push(applied.action);
            clauses.push(`action = $${params.length}`);
          }
          if (applied.entityType) {
            params.push(applied.entityType);
            clauses.push(`entity_type = $${params.length}`);
          }
          if (applied.actorId) {
            params.push(applied.actorId);
            clauses.push(`actor_id = $${params.length}`);
          }
          if (applied.from) {
            params.push(applied.from);
            clauses.push(`created_at >= $${params.length}::timestamptz`);
          }
          if (applied.to) {
            params.push(applied.to);
            clauses.push(`created_at <= $${params.length}::timestamptz`);
          }

          const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";

          const total = await tx.query<{ c: number }>(
            `SELECT count(*)::int AS c FROM audit_log ${where}`,
            params
          );
          const rows = await tx.query<AuditRow>(
            `SELECT ${AUDIT_COLUMNS} FROM audit_log ${where}
                ORDER BY created_at DESC, id DESC
                LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
            [...params, limit, offset]
          );

          return {
            entries: rows.rows.map(rowToAuditEntry),
            total: total.rows[0]?.c ?? 0,
            limit,
            offset,
          };
        })
      );
    },

    async anonymizeStaffAudit(staffId) {
      return safe("anonymizeStaffAudit", 0, () =>
        db.run(async (tx) => {
          // Audit records are retained for accountability, but the personal
          // identifiers of a deleted staff actor are removed from the history.
          const result = await tx.query(
            `UPDATE audit_log
                SET actor_id = NULL, actor_name = $2, actor_email = NULL
              WHERE actor_id = $1`,
            [staffId, ERASED_ACTOR_NAME]
          );
          return result.rowCount ?? 0;
        })
      );
    },

    async purgeAudit(days) {
      return safe("purgeAudit", 0, () =>
        db.run(async (tx) => {
          // Same guard as SQLite: a non-positive window would delete the whole
          // audit trail, which is never what a retention job means.
          const span = days === undefined ? 365 : days;
          if (!Number.isFinite(span) || span <= 0) return 0;
          const result = await tx.query(
            `DELETE FROM audit_log
              WHERE created_at < now() - make_interval(secs => $1::double precision)`,
            [span * 24 * 60 * 60]
          );
          return result.rowCount ?? 0;
        })
      );
    },
  };
}
