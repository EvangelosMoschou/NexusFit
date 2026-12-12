import { randomUUID } from "node:crypto";
import { defaultGymConfig } from "@/config/gymConfig";
import type { Repository } from "../repository";
import type {
  AccessAlert,
  AccessEvent,
  AccessEventWithMember,
  DbVisit,
  InsideMember,
  VisitWithMember,
} from "../types";
import { int8ToId, toIso, toIsoOrNull, type PgQueryable, type TenantDb } from "./client";

// Visits, check-in/check-out, occupancy and access events, against Postgres.
//
// The SQLite modules (`visits.ts`, `accessEvents.ts`) are the specification and
// this file mirrors them query for query. Two things could NOT be mirrored
// literally, and they are the interesting part of the port:
//
//  1. TIME. SQLite stored ISO-8601 TEXT and compared it lexicographically, which
//     was correct only because every writer used `toISOString()`. The Postgres
//     columns are TIMESTAMPTZ, so comparisons are instant comparisons and every
//     window is a real interval: `now() - make_interval(secs => $n)`. One `now()`
//     per transaction makes all predicates in a unit of work agree with each
//     other, which the SQLite version got by computing `Date.now()` once per call.
//
//     The bounded checkout rule - "close at base + window, never later than now" -
//     is preserved exactly via `LEAST(now(), base + window)`. That rule is what
//     keeps occupancy history truthful: a visit forgotten for three days closes
//     at its 8-hour boundary, not at the moment the sweep noticed.
//
//  2. CONCURRENCY. `checkInMember` in SQLite ran inside `BEGIN IMMEDIATE` and
//     relied on a unique index to catch a second open visit. Postgres is
//     concurrent, so the same read-then-insert can interleave between two
//     requests. The invariant is therefore enforced by the database - the partial
//     unique index added in `005_visits_one_open_per_member.sql` - and the INSERT
//     uses `ON CONFLICT ... DO NOTHING` so losing the race is a normal outcome
//     (`already_in`) rather than an error.
//
//     `ON CONFLICT DO NOTHING` also matters for a reason specific to Postgres:
//     SQLite's `catch UNIQUE -> ROLLBACK -> re-read` cannot be ported literally,
//     because a failed statement aborts the *whole* Postgres transaction and every
//     later statement dies with 25P02 until rollback. DO NOTHING never raises.
//
// ROW SHAPE. The committed schema names the columns `check_in_at`/`check_out_at`
// while `DbVisit` (and every consumer) says `checked_in_at`/`checked_out_at`, and
// `visits` has no `created_at` column at all. Both are bridged in `rowToVisit`.

/** Open visits older than this are considered forgotten (SQLite: STALE_VISIT_HOURS). */
const STALE_VISIT_SECONDS = 8 * 60 * 60;

/** Seconds in a day, for the day-granularity windows. */
const DAY_SECONDS = 24 * 60 * 60;

/**
 * The tenant value written into every INSERT.
 *
 * Taken from the same variable the row-level policy validates against, so an
 * INSERT cannot disagree with its own WITH CHECK and a caller cannot write a row
 * for a tenant it is not scoped to. When the variable is unset it evaluates to
 * NULL, the NOT NULL constraint rejects the row, and the method fails closed.
 */
const TENANT_VALUE = "current_setting('app.tenant_id')";

const VISIT_COLUMNS = "id, member_id, check_in_at, check_out_at, last_activity_at";

type VisitsRepository = Pick<
  Repository,
  | "getOccupancy"
  | "getInsideMembers"
  | "getRecentVisits"
  | "getVisitIntervalsSince"
  | "getMemberVisits"
  | "getMemberVisitCount"
  | "getMemberVisitStatus"
  | "getReentryCooldownSeconds"
  | "getLastCheckoutAt"
  | "touchMemberVisit"
  | "checkInMember"
  | "checkOutMember"
  | "closeStaleVisits"
  | "closeIdleVisits"
  | "recordAccessEvent"
  | "countAccessEvents"
  | "listMemberAccessEvents"
  | "listAccessAlerts"
  | "listRecentAccessEvents"
  | "purgeAccessEvents"
>;

// ---------------------------------------------------------------------------
// Row shapes and mapping
// ---------------------------------------------------------------------------

interface VisitRow {
  id: string;
  member_id: string;
  check_in_at: Date | string;
  check_out_at: Date | string | null;
  last_activity_at: Date | string | null;
}

interface InsideRow {
  member_id: string;
  member_code: string;
  full_name: string;
  check_in_at: Date | string;
}

interface RecentVisitRow extends VisitRow {
  member_code: string;
  full_name: string;
}

interface AccessEventRow {
  id: unknown;
  member_id: string;
  event_type: string;
  details: unknown;
  created_at: Date | string;
}

/**
 * Maps a `visits` row to the interface's `DbVisit`.
 *
 * Three renames happen here, and each is easy to get silently wrong:
 *  - `check_in_at` -> `checked_in_at`, `check_out_at` -> `checked_out_at`;
 *  - `created_at` does not exist in the Postgres table, so it is reported as the
 *    check-in instant. `checkInMember` wrote `created_at` and `checked_in_at`
 *    from the same `now` in SQLite, so this reproduces the stored value exactly
 *    for every row this layer creates; for migrated rows it is the only
 *    defensible answer, because the original insertion time was never stored;
 *  - timestamps arrive as `Date` objects from both drivers and the interface
 *    promises ISO strings.
 */
function rowToVisit(row: VisitRow): DbVisit {
  return {
    id: String(row.id),
    member_id: String(row.member_id),
    checked_in_at: toIso(row.check_in_at),
    checked_out_at: toIsoOrNull(row.check_out_at),
    last_activity_at: toIsoOrNull(row.last_activity_at),
    created_at: toIso(row.check_in_at),
  };
}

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
      // Unparseable details must not fail the read: SQLite's rowToAccessEvent
      // returned `{}` for exactly this case.
    }
  }
  return {};
}

function rowToAccessEvent(row: AccessEventRow): AccessEvent {
  return {
    // `access_events.id` is BIGINT IDENTITY. `pg` hands it back as a string,
    // PGlite as a number; the interface says string, so both are normalised.
    id: int8ToId(row.id),
    member_id: String(row.member_id),
    event_type: String(row.event_type),
    details: asRecord(row.details),
    created_at: toIso(row.created_at),
  };
}

/**
 * The same try/catch/fallback contract the SQLite modules honour.
 *
 * Callers rely on it: an occupancy read that throws would take down the admin
 * dashboard, where the SQLite version returned `{ inside: 0, capacity: 0 }`.
 * Postgres adds failure modes SQLite did not have (pool exhaustion, statement
 * timeouts) and none of them justify changing the interface's contract.
 */
async function safe<T>(name: string, fallback: T, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    console.error(`[postgres] ${name} failed:`, err);
    return fallback;
  }
}

/** A numeric argument, falling back when absent (SQLite's default parameters). */
function finiteOr(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/**
 * A day window for the count reads.
 *
 * `null` means "the argument was not a number", which SQLite turned into an
 * `Invalid Date` and then into its 0 fallback; the caller returns 0.
 */
function daySpan(value: number | undefined, fallback: number): number | null {
  const raw = value === undefined ? fallback : value;
  return Number.isFinite(raw) ? raw : null;
}

/**
 * A day window for the purge paths.
 *
 * SQLite refused to purge on a non-positive or non-finite window (`days <= 0`),
 * because "delete everything older than now" is never what a retention job
 * means. `null` means "do nothing".
 */
function purgeSpan(value: number | undefined, fallback: number): number | null {
  const raw = value === undefined ? fallback : value;
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

/** `LIMIT` value: a finite, non-negative integer. */
function limitValue(value: number | undefined, fallback: number): number {
  const raw = value === undefined ? fallback : value;
  if (!Number.isFinite(raw)) return fallback;
  // SQLite's `LIMIT -1` meant "no limit" and Postgres rejects a negative limit;
  // clamping keeps a stray -1 from turning a read into an error.
  return Math.max(0, Math.trunc(raw));
}

/** `LIMIT` value clamped into the range SQLite's own `Math.min/max` enforced. */
function scaledLimit(value: number | undefined, fallback: number, max: number): number {
  const raw = value === undefined ? fallback : value;
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(raw)));
}

/**
 * The "is this visit still considered open" predicate, shared by every read.
 *
 * SQLite passed two nullable cutoffs and wrote `(? IS NULL OR ...)`; here the
 * idle clause is only emitted when the gym configures an idle timeout, which is
 * the same test without an ambiguous parameter type.
 *
 * `start` is the first positional parameter index, so callers can put other
 * parameters before the window without renumbering by hand. `prefix` qualifies
 * the columns when the query joins `visits` under an alias.
 */
function openVisitFilter(
  start: number,
  idleSeconds: number | null,
  prefix = ""
): { sql: string; params: unknown[] } {
  const params: unknown[] = [STALE_VISIT_SECONDS];
  let sql = `${prefix}check_in_at >= now() - make_interval(secs => $${start}::double precision)`;
  if (idleSeconds !== null) {
    params.push(idleSeconds);
    const index = start + params.length - 1;
    sql +=
      ` AND COALESCE(${prefix}last_activity_at, ${prefix}check_in_at)` +
      ` >= now() - make_interval(secs => $${index}::double precision)`;
  }
  return { sql, params };
}

// ---------------------------------------------------------------------------
// Closing visits at their accurate boundary
// ---------------------------------------------------------------------------

/**
 * Closes matching open visits at `base + window` seconds, or at `now` when that
 * would be in the future - SQLite's `boundedCheckoutIso`.
 *
 * One statement rather than SQLite's select-then-update loop: the predicate is
 * evaluated under the row lock, so two sweeps running at once cannot both count
 * the same visit, and the boundary is computed by the database from the actual
 * column value instead of from a value read a moment earlier.
 */
async function closeVisitsWithWindow(
  tx: PgQueryable,
  base: "check_in_at" | "activity",
  seconds: number,
  memberId?: string
): Promise<number> {
  const baseExpr =
    base === "check_in_at" ? "check_in_at" : "COALESCE(last_activity_at, check_in_at)";
  const memberClause = memberId === undefined ? "" : "AND member_id = $2";
  const params: unknown[] = memberId === undefined ? [seconds] : [seconds, memberId];

  const result = await tx.query(
    `UPDATE visits
        SET check_out_at = LEAST(now(), ${baseExpr} + make_interval(secs => $1::double precision))
      WHERE check_out_at IS NULL
        AND ${baseExpr} < now() - make_interval(secs => $1::double precision)
        ${memberClause}`,
    params
  );
  return result.rowCount ?? 0;
}

/** The newest still-open visit for a member, whatever its age. */
async function selectOpenVisit(tx: PgQueryable, memberId: string): Promise<VisitRow | undefined> {
  const rows = await tx.query<VisitRow>(
    `SELECT ${VISIT_COLUMNS} FROM visits
      WHERE member_id = $1 AND check_out_at IS NULL
      ORDER BY check_in_at DESC
      LIMIT 1`,
    [memberId]
  );
  return rows.rows[0];
}

// ---------------------------------------------------------------------------
// Gym configuration: the three scalars occupancy depends on
// ---------------------------------------------------------------------------

interface OccupancySettings {
  capacity: number;
  idleMinutes: number;
  reentryMinutes: number;
}

/**
 * Reads `capacity`, `idleCheckoutMinutes` and `reentryCooldownMinutes` from the
 * saved gym config, merged over the defaults - the same top-level spread
 * `getSavedGymConfig` performs.
 *
 * Deliberately narrow: the legal-disclosure merge in `gymConfig.ts` decides what
 * members see in the Terms/Privacy modals and is owned by the config port. None
 * of the three fields below is touched by any branch of that merge, so this reads
 * the row directly instead of duplicating (and eventually diverging from) that
 * logic. An absent row means a fresh tenant, which is why the defaults are the
 * fallback rather than zero.
 */
async function readOccupancySettings(tx: PgQueryable): Promise<OccupancySettings> {
  const row = await tx.query<{ value: unknown }>(
    "SELECT value FROM site_config WHERE key = 'gym_config'"
  );
  const saved = asRecord(row.rows[0]?.value);
  return {
    // `|| 0` in the SQLite version: a saved zero means "no capacity advertised",
    // while an absent key means "the default applies".
    capacity: finiteOr(saved.capacity ?? defaultGymConfig.capacity, 0) || 0,
    idleMinutes:
      finiteOr(saved.idleCheckoutMinutes ?? defaultGymConfig.idleCheckoutMinutes, 0) || 0,
    reentryMinutes:
      finiteOr(saved.reentryCooldownMinutes ?? defaultGymConfig.reentryCooldownMinutes, 0) || 0,
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createVisitsPg(db: TenantDb): VisitsRepository {
  return {
    // -- occupancy ---------------------------------------------------------

    async getOccupancy() {
      return safe("getOccupancy", { inside: 0, capacity: 0 }, () =>
        db.run(async (tx) => {
          const settings = await readOccupancySettings(tx);
          const filter = openVisitFilter(
            1,
            settings.idleMinutes > 0 ? settings.idleMinutes * 60 : null
          );
          const row = await tx.query<{ inside: number }>(
            `SELECT count(*)::int AS inside FROM visits
              WHERE check_out_at IS NULL AND ${filter.sql}`,
            filter.params
          );
          return { inside: row.rows[0]?.inside ?? 0, capacity: settings.capacity };
        })
      );
    },

    async getInsideMembers() {
      return safe("getInsideMembers", [] as InsideMember[], () =>
        db.run(async (tx) => {
          const settings = await readOccupancySettings(tx);
          const filter = openVisitFilter(
            1,
            settings.idleMinutes > 0 ? settings.idleMinutes * 60 : null,
            "v."
          );
          const rows = await tx.query<InsideRow>(
            `SELECT v.member_id, m.member_code, m.full_name, v.check_in_at
               FROM visits v
               JOIN members m ON m.id = v.member_id
              WHERE v.check_out_at IS NULL AND ${filter.sql}
              ORDER BY v.check_in_at ASC`,
            filter.params
          );
          return rows.rows.map((row) => ({
            member_id: String(row.member_id),
            member_code: String(row.member_code),
            full_name: String(row.full_name),
            checked_in_at: toIso(row.check_in_at),
          }));
        })
      );
    },

    async getRecentVisits(limit = 50) {
      return safe("getRecentVisits", [] as VisitWithMember[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<RecentVisitRow>(
            `SELECT v.id, v.member_id, v.check_in_at, v.check_out_at, v.last_activity_at,
                    m.member_code, m.full_name
               FROM visits v
               JOIN members m ON m.id = v.member_id
              ORDER BY v.check_in_at DESC, v.id DESC
              LIMIT $1`,
            [limitValue(limit, 50)]
          );
          return rows.rows.map((row) => ({
            ...rowToVisit(row),
            member_code: String(row.member_code),
            full_name: String(row.full_name),
          }));
        })
      );
    },

    async getVisitIntervalsSince(since) {
      return safe(
        "getVisitIntervalsSince",
        [] as Array<{
          checked_in_at: string;
          checked_out_at: string | null;
        }>,
        () =>
          db.run(async (tx) => {
            const rows = await tx.query<{
              check_in_at: Date | string;
              check_out_at: Date | string | null;
            }>(
              `SELECT check_in_at, check_out_at FROM visits
              WHERE check_in_at >= $1::timestamptz
              ORDER BY check_in_at ASC`,
              [since]
            );
            return rows.rows.map((row) => ({
              checked_in_at: toIso(row.check_in_at),
              checked_out_at: toIsoOrNull(row.check_out_at),
            }));
          })
      );
    },

    async getMemberVisits(memberId, limit) {
      return safe("getMemberVisits", [] as DbVisit[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<VisitRow>(
            `SELECT ${VISIT_COLUMNS} FROM visits
              WHERE member_id = $1
              ORDER BY check_in_at DESC
              LIMIT $2`,
            [memberId, limitValue(limit, 20)]
          );
          return rows.rows.map(rowToVisit);
        })
      );
    },

    async getMemberVisitCount(memberId, days) {
      return safe("getMemberVisitCount", 0, () =>
        db.run(async (tx) => {
          const span = daySpan(days, 30);
          if (span === null) return 0;
          const row = await tx.query<{ c: number }>(
            `SELECT count(*)::int AS c FROM visits
              WHERE member_id = $1
                AND check_in_at >= now() - make_interval(secs => $2::double precision)`,
            [memberId, span * DAY_SECONDS]
          );
          return row.rows[0]?.c ?? 0;
        })
      );
    },

    async getMemberVisitStatus(memberId) {
      // The fallback is typed explicitly: the callback narrows to a discriminated
      // union, and "not inside" must stay assignable to the method's declared type.
      return safe<{ inside: boolean; since: string | null }>(
        "getMemberVisitStatus",
        { inside: false, since: null },
        () =>
          db.run(async (tx) => {
            const settings = await readOccupancySettings(tx);
            const filter = openVisitFilter(
              2,
              settings.idleMinutes > 0 ? settings.idleMinutes * 60 : null
            );
            const rows = await tx.query<{ check_in_at: Date | string }>(
              `SELECT check_in_at FROM visits
              WHERE member_id = $1 AND check_out_at IS NULL AND ${filter.sql}
              ORDER BY check_in_at DESC
              LIMIT 1`,
              [memberId, ...filter.params]
            );
            const row = rows.rows[0];
            return row
              ? { inside: true, since: toIso(row.check_in_at) }
              : { inside: false, since: null };
          })
      );
    },

    async getReentryCooldownSeconds(memberId) {
      return safe("getReentryCooldownSeconds", 0, () =>
        db.run(async (tx) => {
          const settings = await readOccupancySettings(tx);
          // A cooldown of zero (the default) means the feature is off; the SQLite
          // version returned before touching the visits table at all.
          if (settings.reentryMinutes <= 0) return 0;

          // The remaining seconds are computed by the database against its own
          // clock. Mixing the app's `Date.now()` with a stored database timestamp
          // is the kind of skew that shows up as a cooldown that never ends.
          const rows = await tx.query<{ remaining: number | null }>(
            `SELECT ceil(extract(epoch from (
                       check_out_at + make_interval(secs => $2::double precision) - now()
                     )))::int AS remaining
               FROM visits
              WHERE member_id = $1 AND check_out_at IS NOT NULL
              ORDER BY check_out_at DESC
              LIMIT 1`,
            [memberId, settings.reentryMinutes * 60]
          );
          const remaining = rows.rows[0]?.remaining ?? null;
          // ceil() of an elapsed window is <= 0 once the cooldown is over.
          return remaining !== null && remaining > 0 ? remaining : 0;
        })
      );
    },

    async getLastCheckoutAt(memberId) {
      return safe("getLastCheckoutAt", null as string | null, () =>
        db.run(async (tx) => {
          const rows = await tx.query<{ check_out_at: Date | string | null }>(
            `SELECT check_out_at FROM visits
              WHERE member_id = $1 AND check_out_at IS NOT NULL
              ORDER BY check_out_at DESC
              LIMIT 1`,
            [memberId]
          );
          return toIsoOrNull(rows.rows[0]?.check_out_at ?? null);
        })
      );
    },

    async touchMemberVisit(memberId) {
      return safe("touchMemberVisit", false, () =>
        db.run(async (tx) => {
          const settings = await readOccupancySettings(tx);
          const filter = openVisitFilter(
            2,
            settings.idleMinutes > 0 ? settings.idleMinutes * 60 : null
          );
          // The inner SELECT uses the same stale/idle predicate as the reads, so a
          // heartbeat cannot revive a visit that has already crossed a threshold -
          // that is what makes idle auto-checkout meaningful.
          const result = await tx.query<{ id: string }>(
            `UPDATE visits SET last_activity_at = now()
              WHERE id = (
                SELECT id FROM visits
                 WHERE member_id = $1 AND check_out_at IS NULL AND ${filter.sql}
                 ORDER BY check_in_at DESC
                 LIMIT 1
              )
              RETURNING id`,
            [memberId, ...filter.params]
          );
          return result.rows.length > 0;
        })
      );
    },

    async checkInMember(memberId) {
      return safe(
        "checkInMember",
        { status: "unknown" as const } as {
          status: "in" | "already_in" | "unknown";
          visit?: DbVisit;
        },
        () =>
          db.run(async (tx) => {
            const settings = await readOccupancySettings(tx);

            // Reading the member is also the tenant check: another gym's member is
            // invisible under RLS, so it is "unknown" here exactly as a missing id
            // is.
            const member = await tx.query<{ id: string }>("SELECT id FROM members WHERE id = $1", [
              memberId,
            ]);
            if (member.rows.length === 0) return { status: "unknown" as const };

            // Close forgotten visits at their accurate expiry boundary before
            // asking whether the member is inside; otherwise a visit the member
            // never checked out of would make them permanently "already_in".
            await closeVisitsWithWindow(tx, "check_in_at", STALE_VISIT_SECONDS, memberId);
            if (settings.idleMinutes > 0) {
              await closeVisitsWithWindow(tx, "activity", settings.idleMinutes * 60, memberId);
            }

            const open = await selectOpenVisit(tx, memberId);
            if (open) return { status: "already_in" as const, visit: rowToVisit(open) };

            // The insert is the guarantee, not the read above: if another request
            // checked this member in between, the partial unique index turns this
            // into a no-op instead of a second open visit. `DO NOTHING` rather than
            // letting 23505 abort the transaction, so the losing request can still
            // read the winner's row and answer `already_in`.
            const inserted = await tx.query<VisitRow>(
              `INSERT INTO visits (id, tenant_id, member_id, check_in_at, check_out_at, last_activity_at)
               VALUES ($1, ${TENANT_VALUE}, $2, now(), NULL, now())
               ON CONFLICT (tenant_id, member_id) WHERE check_out_at IS NULL DO NOTHING
               RETURNING ${VISIT_COLUMNS}`,
              [`visit-${randomUUID()}`, memberId]
            );
            if (inserted.rows[0])
              return { status: "in" as const, visit: rowToVisit(inserted.rows[0]) };

            // Lost the race. The winner's row is the open visit.
            const concurrent = await selectOpenVisit(tx, memberId);
            return concurrent
              ? { status: "already_in" as const, visit: rowToVisit(concurrent) }
              : { status: "unknown" as const };
          })
      );
    },

    async checkOutMember(memberId) {
      return safe(
        "checkOutMember",
        { status: "not_in" as const } as { status: "out" | "not_in"; visit?: DbVisit },
        () =>
          db.run(async (tx) => {
            // One statement instead of SQLite's read-then-update: the row lock and
            // the `IS NULL` recheck make a second concurrent check-out a no-op
            // rather than a second writer of `check_out_at`.
            const rows = await tx.query<VisitRow>(
              `UPDATE visits SET check_out_at = now()
                WHERE id = (
                  SELECT id FROM visits
                   WHERE member_id = $1 AND check_out_at IS NULL
                   ORDER BY check_in_at DESC
                   LIMIT 1
                )
                RETURNING ${VISIT_COLUMNS}`,
              [memberId]
            );
            const row = rows.rows[0];
            return row
              ? { status: "out" as const, visit: rowToVisit(row) }
              : { status: "not_in" as const };
          })
      );
    },

    async closeStaleVisits() {
      return safe("closeStaleVisits", 0, () =>
        db.run((tx) => closeVisitsWithWindow(tx, "check_in_at", STALE_VISIT_SECONDS))
      );
    },

    async closeIdleVisits() {
      return safe("closeIdleVisits", 0, () =>
        db.run(async (tx) => {
          const settings = await readOccupancySettings(tx);
          // Same guard as `closeIdleVisits(minutes)` in SQLite: a non-positive or
          // non-finite window is "feature disabled", not "close everything now".
          if (!Number.isFinite(settings.idleMinutes) || settings.idleMinutes <= 0) return 0;
          return closeVisitsWithWindow(tx, "activity", settings.idleMinutes * 60);
        })
      );
    },

    // -- access events -----------------------------------------------------

    async recordAccessEvent(memberId, eventType, details) {
      return safe("recordAccessEvent", false, () =>
        db.run(async (tx) => {
          await tx.query(
            `INSERT INTO access_events (tenant_id, member_id, event_type, details)
             VALUES (${TENANT_VALUE}, $1, $2, $3::jsonb)`,
            [memberId, eventType, JSON.stringify(details ?? {})]
          );
          return true;
        })
      );
    },

    async countAccessEvents(memberId, days) {
      return safe("countAccessEvents", 0, () =>
        db.run(async (tx) => {
          const span = daySpan(days, 7);
          if (span === null) return 0;
          const row = await tx.query<{ c: number }>(
            `SELECT count(*)::int AS c FROM access_events
              WHERE member_id = $1
                AND created_at >= now() - make_interval(secs => $2::double precision)`,
            [memberId, span * DAY_SECONDS]
          );
          return row.rows[0]?.c ?? 0;
        })
      );
    },

    async listMemberAccessEvents(memberId, limit) {
      return safe("listMemberAccessEvents", [] as AccessEvent[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<AccessEventRow>(
            `SELECT id, member_id, event_type, details, created_at FROM access_events
              WHERE member_id = $1
              ORDER BY created_at DESC, id DESC
              LIMIT $2`,
            [memberId, scaledLimit(limit, 1000, 1000)]
          );
          return rows.rows.map(rowToAccessEvent);
        })
      );
    },

    async listAccessAlerts(threshold, days) {
      return safe("listAccessAlerts", [] as AccessAlert[], () =>
        db.run(async (tx) => {
          const span = daySpan(days, 7);
          if (span === null) return [];
          const minimum = finiteOr(threshold, 1);
          const rows = await tx.query<{
            member_id: string;
            member_code: string;
            full_name: string;
            event_count: number;
            last_event_at: Date | string;
            event_types: string | null;
          }>(
            // SQLite used GROUP_CONCAT(DISTINCT ...) whose order was unspecified;
            // ordering the aggregate explicitly costs nothing and makes the output
            // deterministic. `GROUP BY` lists the joined columns Postgres requires
            // (SQLite implied them through the member id).
            `SELECT e.member_id, m.member_code, m.full_name,
                    count(*)::int AS event_count,
                    max(e.created_at) AS last_event_at,
                    string_agg(DISTINCT e.event_type, ',' ORDER BY e.event_type) AS event_types
               FROM access_events e
               JOIN members m ON m.id = e.member_id
              WHERE e.created_at >= now() - make_interval(secs => $1::double precision)
              GROUP BY e.member_id, m.member_code, m.full_name
             HAVING count(*) > $2
              ORDER BY event_count DESC, last_event_at DESC`,
            [span * DAY_SECONDS, minimum]
          );
          return rows.rows.map((row) => ({
            member_id: String(row.member_id),
            member_code: String(row.member_code),
            full_name: String(row.full_name),
            event_count: Number(row.event_count),
            last_event_at: toIso(row.last_event_at),
            event_types: String(row.event_types ?? "")
              .split(",")
              .filter(Boolean),
          }));
        })
      );
    },

    async listRecentAccessEvents(limit) {
      return safe("listRecentAccessEvents", [] as AccessEventWithMember[], () =>
        db.run(async (tx) => {
          const rows = await tx.query<AccessEventRow & { member_code: string; full_name: string }>(
            `SELECT e.id, e.member_id, e.event_type, e.details, e.created_at,
                    m.member_code, m.full_name
               FROM access_events e
               JOIN members m ON m.id = e.member_id
              ORDER BY e.created_at DESC, e.id DESC
              LIMIT $1`,
            [scaledLimit(limit, 50, 200)]
          );
          return rows.rows.map((row) => ({
            ...rowToAccessEvent(row),
            member_code: String(row.member_code),
            full_name: String(row.full_name),
          }));
        })
      );
    },

    async purgeAccessEvents(days) {
      return safe("purgeAccessEvents", 0, () =>
        db.run(async (tx) => {
          const span = purgeSpan(days, 365);
          if (span === null) return 0;
          const result = await tx.query(
            `DELETE FROM access_events
              WHERE created_at < now() - make_interval(secs => $1::double precision)`,
            [span * DAY_SECONDS]
          );
          return result.rowCount ?? 0;
        })
      );
    },
  };
}
