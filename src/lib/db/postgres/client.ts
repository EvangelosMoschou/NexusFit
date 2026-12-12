// The shared Postgres connection helper for the repository port.
//
// Two jobs, and both of them are correctness-critical rather than convenience:
//
//  1. TENANT SCOPING. Isolation is now a row-level policy (002_rls.sql), and a
//     policy only applies when the session variable it reads is set. Every
//     method therefore runs inside a transaction that begins by selecting the
//     tenant. Transaction scope, not connection scope: `set_config(..., true)` is
//     the parameterisable equivalent of `SET LOCAL`, so a pooled connection
//     cannot carry one gym's identity into the next request.
//
//  2. ONE TRANSACTION PER UNIT OF WORK. Writing BEGIN/COMMIT as bare queries is
//     safe on `pg` (one connection, one in-flight transaction) but NOT on
//     PGlite, whose exclusivity is per-call: two overlapping withTenant calls
//     would interleave their BEGINs and silently share a single transaction,
//     which would make a concurrency test pass for the wrong reason. So when the
//     driver offers a transaction primitive (`PGlite.transaction`) we use it -
//     it holds the lock for the whole callback - and only fall back to explicit
//     BEGIN/COMMIT on a driver that does not (`pg.PoolClient`).
//
// Driver typing: the production driver is `pg`, which is deliberately NOT a
// dependency of this repo (the integration lane owns package.json). So these are
// minimal structural types: `pg.Pool`/`pg.PoolClient` and `PGlite` both satisfy
// them without an import, and neither is required to build or test.

/** The subset of a driver query result the repository reads. */
export interface PgResult<R> {
  rows: R[];
  /**
   * Rows affected by an INSERT/UPDATE/DELETE (null for statements that report no
   * count).
   *
   * Declared optional-and-nullable on purpose: this type is the *driver-facing*
   * shape, and the two drivers differ. `pg` reports `number | null`, PGlite
   * reports `number | undefined` for statements that return no count. Widening
   * here is what lets a real driver and the in-process one both satisfy
   * `PgQueryable`; `toPgResult()` normalises to a definite value at the boundary.
   */
  rowCount?: number | null;
}

/** Anything that can run one parameterised statement. */
export interface PgQueryable {
  query<R = Record<string, unknown>>(
    text: string,
    params?: readonly unknown[]
  ): Promise<PgResult<R>>;
}

/**
 * A driver that can hand out a genuinely exclusive transaction (PGlite).
 *
 * Structural on purpose: `PGlite` satisfies it without being imported here.
 */
export interface PgTransactional extends PgQueryable {
  transaction<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
}

/** A `pg.Pool`-shaped pool. */
export interface PgPool {
  connect(): Promise<PgPoolClient>;
}

/** A `pg.PoolClient`-shaped client. */
export interface PgPoolClient extends PgQueryable {
  release(): void;
}

/**
 * The role the application must run as.
 *
 * `003_roles.sql` makes this role NOSUPERUSER, and that is the half of the RLS
 * guarantee that is easy to lose: a superuser bypasses every policy silently, so
 * a test that happens to connect as one proves nothing. Selecting the role
 * explicitly makes the test honest even when the harness connects as the
 * superuser, and is a no-op in production where the connection is already
 * `nexusfit_app` (a role may always SET ROLE to itself).
 */
export const APP_ROLE = "nexusfit_app";

function normaliseRowCount(result: { rowCount?: number | null }): number | null {
  // `null` for "statement reports no count" is the interface's contract; the
  // drivers disagree between null and undefined, so collapse both to null.
  return typeof result.rowCount === "number" ? result.rowCount : null;
}

function isTransactional(db: PgQueryable): db is PgTransactional {
  return typeof (db as Partial<PgTransactional>).transaction === "function";
}

async function beginScoped(tx: PgQueryable, tenantId: string): Promise<void> {
  // ORDER MATTERS ONLY IN THAT BOTH PRECEDE THE WORK: the role determines which
  // policies are consulted, and the variable is what they read.
  await tx.query(`SET LOCAL ROLE ${APP_ROLE}`);

  // `SET LOCAL app.tenant_id = $1` is a syntax error (SET is a utility
  // statement and takes no bind parameters), so the value is bound through
  // set_config instead. The third argument `true` is what gives it SET LOCAL
  // semantics: it is reverted at the end of the transaction.
  //
  // Binding rather than interpolating is deliberate. The tenant id reaches this
  // function from a Host header lookup, so string interpolation here would be a
  // tenant-boundary injection; there is no escaping to get wrong.
  await tx.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
}

/**
 * Runs `fn` inside one transaction scoped to `tenantId`, and releases nothing
 * (the caller owns the connection).
 *
 * Prefer {@link withTenantFromPool} for a `pg.Pool`; pass a `pg.PoolClient`
 * directly here when the caller already holds one. Passing a *pool* to this
 * function would be a serious bug, because the pool may hand each statement to a
 * different connection - the BEGIN and the work would then run in different
 * transactions - so that case is rejected loudly.
 */
export async function withTenant<T>(
  db: PgQueryable,
  tenantId: string,
  fn: (tx: PgQueryable) => Promise<T>
): Promise<T> {
  if (typeof (db as Partial<PgPool>).connect === "function" && !("release" in db)) {
    // A pool, not a client: BEGIN and COMMIT could land on different
    // connections, and the tenant variable would not be visible to the work.
    throw new Error(
      "withTenant() was given a pool; use withTenantFromPool(pool, tenantId, fn) instead"
    );
  }

  if (isTransactional(db)) {
    // PGlite: holds exclusivity for the whole callback, which is what keeps two
    // overlapping units of work from sharing one transaction.
    return db.transaction(async (tx) => {
      await beginScoped(tx, tenantId);
      return fn(tx);
    });
  }

  // pg-shaped client: one connection, so explicit transaction control is safe.
  await db.query("BEGIN");
  try {
    await beginScoped(db, tenantId);
    const result = await fn(db);
    await db.query("COMMIT");
    return result;
  } catch (err) {
    // While the transaction is already aborted (any failed statement) ROLLBACK
    // still works; if the connection itself is gone there is nothing to undo, and
    // a throw from the cleanup path must not mask the original error.
    try {
      await db.query("ROLLBACK");
    } catch {
      // Deliberately swallowed: the original error is the one worth reporting.
    }
    throw err;
  }
}

/**
 * Acquires a connection from a `pg.Pool`, runs {@link withTenant}, and always
 * releases the connection - including when `fn` throws, which is the case that
 * leaks a pool slot in production.
 */
export async function withTenantFromPool<T>(
  pool: PgPool,
  tenantId: string,
  fn: (tx: PgQueryable) => Promise<T>
): Promise<T> {
  const client = await pool.connect();
  try {
    // `release()` is deliberately not passed an error: pg's `release(err)`
    // destroys the connection, and a failed business operation is not a broken
    // connection - withTenant has already rolled it back.
    return await withTenant(client, tenantId, fn);
  } finally {
    client.release();
  }
}

/** A repository bound to one tenant, sharing the pool it was created from. */
export interface TenantDb {
  run<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T>;
}

/** Binds `tenantId` once, so no method can forget to scope its transaction. */
export function createTenantDb(pool: PgPool, tenantId: string): TenantDb {
  return {
    run<T>(fn: (tx: PgQueryable) => Promise<T>): Promise<T> {
      return withTenantFromPool(pool, tenantId, fn);
    },
  };
}

/** Adapts any driver result set to the normalised {@link PgResult}. */
export function toPgResult<R>(result: { rows?: R[]; rowCount?: number | null }): PgResult<R> {
  return { rows: result.rows ?? [], rowCount: normaliseRowCount(result) };
}

/**
 * Reads a TIMESTAMPTZ as the ISO-8601 string the `Repository` interface
 * promises.
 *
 * This is load-bearing: both drivers return a `Date`, and `String(date)` yields
 * `"Thu Nov 26 2026 ..."` - not ISO-8601 - which would silently break every
 * `Date.parse` and every lexical comparison downstream (`formatTime` in the admin
 * UI, `occupancyAnalytics`). SQLite stored ISO text, so ISO text is the contract.
 */
export function toIso(value: unknown): string {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  }
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    // Round-trip through Date so the output is always the canonical
    // `...Z` form even if the driver returned a non-normalised string.
    return Number.isNaN(parsed) ? value : new Date(parsed).toISOString();
  }
  if (typeof value === "number") {
    return new Date(value).toISOString();
  }
  return "";
}

/** {@link toIso} with SQL NULL preserved. */
export function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return toIso(value);
}

/**
 * Reads a BIGINT identity (`access_events.id`, `audit_log.id`) as the string the
 * interface declares.
 *
 * Why this exists: the two drivers disagree. `pg` refuses to parse int8 into a
 * Number (it would corrupt values above 2^53) and hands back a **string**;
 * PGlite parses int8 into a **number**. The interface says `id: string`, and the
 * SQLite implementation produced strings, so both are normalised with `String()`.
 * Nothing is lost: pg never gives us a lossy Number to begin with, and PGlite's
 * Number is exact for any identity below 2^53, which is ~9 quadrillion rows.
 */
export function int8ToId(value: unknown): string {
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      // Could only happen if a driver had already coerced a lossy value; better
      // to surface it than to hand back a subtly wrong id.
      throw new Error(`int8 value ${value} is outside the safe integer range`);
    }
    return String(value);
  }
  return value === null || value === undefined ? "" : String(value);
}

/** The SQLSTATE for a unique-constraint violation. */
export const UNIQUE_VIOLATION = "23505";

/** True for a Postgres unique-constraint error, from any driver. */
export function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && (err as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

/**
 * Epoch milliseconds from whatever a driver returns for TIMESTAMPTZ.
 *
 * `DbMemberSession` and `DbStaffSession` declare their timestamps as numbers, and
 * every caller does arithmetic on them (`expires_at > Date.now()`). A driver
 * hands back a `Date` or an ISO string instead, and a stray string makes those
 * comparisons silently false rather than throwing — which is how the first port
 * let every expired session stay valid.
 */
export function toEpochMs(value: unknown): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function toEpochMsOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  return toEpochMs(value);
}
