import { getPool, hasDatabaseUrl } from "./pool";

/**
 * Verifies that the application's database role cannot bypass Row Level Security.
 *
 * ## Why this is a guard and not a warning
 *
 * Every other check in `src/instrumentation.ts` reports a weakened setting: a
 * short secret, a missing API key. This one is different in kind. The tenant
 * boundary between gyms is a row-level policy, and **a superuser bypasses every
 * policy in the database**. If `DATABASE_URL` names the owner or a superuser, one
 * gym's members, visits and staff are readable by any code path — and it will look
 * like it works, because every query still returns rows.
 *
 * That is exactly the failure mode this project already hit once: `ENABLE ROW
 * LEVEL SECURITY` on its own silently leaked, which is why `002_rls.sql` also
 * forces it and `003_roles.sql` asserts a `NOSUPERUSER` role. The migrations
 * protect the *role*; this protects the *deployment*, because an operator can
 * still point the app at the wrong DSN.
 *
 * ## Why it can be relaxed
 *
 * Migrations, backups and `scripts/verify-postgres.mjs` legitimately connect as a
 * superuser. They do not serve requests. Only the process that answers traffic
 * needs this, so the check lives on the request path and is reported by
 * `/api/health`, which lets a deployment drain itself instead of serving leaked
 * data.
 */

export interface RoleBoundary {
  /** False only when the role is known to be a superuser. */
  ok: boolean;
  /** The role the application actually connected as, when it could be read. */
  role: string | null;
  detail: string;
}

let cached: RoleBoundary | null = null;

/** Clears the memoised result. For tests, and for a pool swap. */
export function resetRoleBoundary(): void {
  cached = null;
}

/**
 * Reads the effective role and whether it is a superuser.
 *
 * Memoised: the answer cannot change while the process runs (it is a property of
 * the DSN), and a health probe should not pay for a query every time. A failure to
 * *ask* is reported as `ok: false` with the reason, because a boundary that cannot
 * be verified must not be assumed to hold.
 */
export async function checkRoleBoundary(): Promise<RoleBoundary> {
  if (cached) return cached;
  if (!hasDatabaseUrl()) {
    cached = { ok: false, role: null, detail: "DATABASE_URL is not set." };
    return cached;
  }

  try {
    const pool = getPool();
    const client = await pool.connect();
    try {
      const result = await client.query<{ rolname: string; rolsuper: boolean }>(
        `SELECT r.rolname, r.rolsuper
           FROM pg_roles r
          WHERE r.rolname = current_user`
      );
      const row = result.rows[0];
      if (!row) {
        cached = { ok: false, role: null, detail: "The current role could not be resolved." };
        return cached;
      }
      cached = row.rolsuper
        ? {
            ok: false,
            role: row.rolname,
            detail:
              `The application connected as "${row.rolname}", which is a SUPERUSER. ` +
              "A superuser bypasses every Row Level Security policy, so tenant " +
              "isolation is void: one gym can read another's members, visits and staff. " +
              "Point DATABASE_URL at the NOSUPERUSER `nexusfit_app` role.",
          }
        : { ok: true, role: row.rolname, detail: `Connected as "${row.rolname}" (NOSUPERUSER).` };
      return cached;
    } finally {
      client.release();
    }
  } catch (err) {
    cached = {
      ok: false,
      role: null,
      detail: `Could not verify the database role: ${err instanceof Error ? err.message : "unknown error"}`,
    };
    return cached;
  }
}

/**
 * Runs the check at boot and logs it.
 *
 * Deliberately does NOT throw: a process that cannot start cannot be diagnosed
 * from its logs. The enforcement point is `/api/health`, which reports 503 when
 * the boundary is void — in the shipped Compose stack that fails the container
 * healthcheck, so `caddy` never receives traffic from a deployment that would leak.
 */
export async function reportRoleBoundary(): Promise<RoleBoundary> {
  const boundary = await checkRoleBoundary();
  if (boundary.ok) {
    console.warn(`[security] ${boundary.detail}`);
  } else {
    console.error(`[security] ${boundary.detail}`);
    console.error(
      "[security] /api/health will report 503 until this is fixed, so the deployment " +
        "is drained rather than served."
    );
  }
  return boundary;
}
