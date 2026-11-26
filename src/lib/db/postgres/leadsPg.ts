import type { Repository } from "../repository";
import type { DbLeadInquiry } from "../types";
import { toIso, type TenantDb } from "./client";

// Contact-form leads and their retention window, against Postgres.
//
// `leads.ts` is the specification, including the parts that are quirks rather
// than design. They are preserved deliberately: a port that "fixes" behaviour
// silently is a port nobody can diff against the original.
//
//  - `saveLead` validates the TRIMMED full name but stores `lead.fullName`
//    untrimmed. That is what the SQLite implementation does, so leading and
//    trailing spaces are stored.
//  - The email is stored as given (not lower-cased); only the lookup index is on
//    `lower(email)`.
//  - `updateLeadStatus` and `deleteLead` return `true` even when no row matched.
//    The SQLite versions never looked at the change count. This is surfaced in
//    tests so the behaviour is a decision rather than an accident.
//  - `purgeExpiredLeads` has NO positivity guard (unlike `purgeAudit`), so
//    `months: 0` really does delete every lead older than now.
//
// The one thing that had to change: the id. SQLite used `lead-${Date.now()}`
// inside a per-tenant file, so a collision needed two leads in the same
// millisecond for the same gym. Postgres shares one table across gyms and ids are
// a global primary key, so the same scheme collides across tenants. The prefix
// and the shape are kept (`lead-<digits>` stays a valid reading of the format),
// with a random suffix after the timestamp so concurrent submissions cannot
// collide.
//
// `purgeExpiredLeads` also uses calendar-month arithmetic, as SQLite's
// `setMonth(getMonth() - months)` did. Postgres clamps to the end of the month
// where JavaScript overflows into the next one (Jan 31 minus one month is Dec 31
// in both, but Mar 31 minus one month is Feb 28 in Postgres and Mar 3 in
// JavaScript); the database behaviour is the defensible one.

type LeadsRepository = Pick<
  Repository,
  "listLeads" | "saveLead" | "updateLeadStatus" | "deleteLead" | "purgeExpiredLeads"
>;

interface LeadRow {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  goal: string | null;
  preferred_plan: string | null;
  notes: string | null;
  status: string;
  created_at: Date | string;
}

const LEAD_COLUMNS = "id, full_name, email, phone, goal, preferred_plan, notes, status, created_at";

/** The same shape the SQLite module used to reject malformed submissions. */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FULL_NAME = 80;
const MIN_FULL_NAME = 2;
const MAX_NOTES = 2000;

function rowToLead(row: LeadRow): DbLeadInquiry {
  return {
    id: String(row.id),
    full_name: String(row.full_name),
    email: String(row.email),
    phone: row.phone === null ? null : String(row.phone),
    goal: row.goal === null ? null : String(row.goal),
    preferred_plan: row.preferred_plan === null ? null : String(row.preferred_plan),
    notes: row.notes === null ? null : String(row.notes),
    status: String(row.status),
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

/** Collapses an optional text column the way `x || null` did in SQLite. */
function optionalText(value: string | undefined): string | null {
  return value ? value : null;
}

export function createLeadsPg(db: TenantDb): LeadsRepository {
  return {
    async listLeads() {
      return safe("listLeads", [] as DbLeadInquiry[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<LeadRow>(
            // `created_at DESC` alone leaves same-millisecond leads unordered;
            // the id tiebreak keeps successive admin reads consistent.
            `SELECT ${LEAD_COLUMNS} FROM lead_inquiries
              ORDER BY created_at DESC, id DESC`
          );
          return rows.rows.map(rowToLead);
        })
      );
    },

    async saveLead(lead) {
      return safe("saveLead", false, async () => {
        const fullName = typeof lead.fullName === "string" ? lead.fullName.trim() : "";
        const notes =
          typeof lead.notes === "string" && lead.notes.length > MAX_NOTES
            ? lead.notes.slice(0, MAX_NOTES)
            : lead.notes;

        // Validation runs before a transaction is opened: a malformed submission
        // should not occupy a pool slot.
        if (
          !EMAIL_PATTERN.test(lead.email) ||
          fullName.length < MIN_FULL_NAME ||
          fullName.length > MAX_FULL_NAME
        ) {
          console.error("[postgres] invalid lead payload:", {
            fullName,
            email: lead.email,
          });
          return false;
        }

        return db.run(async (tx) => {
          // `lead-<epochms>-<random>`: keeps the original readable prefix while
          // making a cross-tenant collision impossible.
          const id = `lead-${Date.now()}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
          await tx.query(
            `INSERT INTO lead_inquiries
               (id, tenant_id, full_name, email, phone, goal, preferred_plan, notes, status)
             VALUES ($1, current_setting('app.tenant_id'), $2, $3, $4, $5, $6, $7, 'pending')`,
            [
              id,
              // Stored untrimmed, exactly as SQLite did (only the validation used
              // the trimmed value).
              lead.fullName,
              lead.email,
              optionalText(lead.phone),
              optionalText(lead.goal),
              optionalText(lead.preferredPlan),
              optionalText(notes),
            ]
          );
          return true;
        });
      });
    },

    async updateLeadStatus(id, status) {
      return safe("updateLeadStatus", false, () =>
        db.run(async (tx) => {
          // Returns true whether or not a row matched - SQLite ignored the change
          // count, and the admin UI shows success either way.
          await tx.query("UPDATE lead_inquiries SET status = $1 WHERE id = $2", [status, id]);
          return true;
        })
      );
    },

    async deleteLead(id) {
      return safe("deleteLead", false, () =>
        db.run(async (tx) => {
          // As above: no change-count check, for compatibility.
          await tx.query("DELETE FROM lead_inquiries WHERE id = $1", [id]);
          return true;
        })
      );
    },

    async purgeExpiredLeads(months) {
      return safe("purgeExpiredLeads", 0, () =>
        db.run(async (tx) => {
          const span = months === undefined ? 12 : months;
          // No positive-guard: `months: 0` deletes everything older than now,
          // which is what the SQLite version did. A non-finite window produced an
          // Invalid Date there and a 0 result, so it is rejected here.
          if (!Number.isFinite(span)) return 0;
          const result = await tx.query(
            `DELETE FROM lead_inquiries
              WHERE created_at < now() - make_interval(months => $1::int)`,
            [Math.trunc(span)]
          );
          return result.rowCount ?? 0;
        })
      );
    },
  };
}
