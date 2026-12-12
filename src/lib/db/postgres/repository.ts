import type { Repository } from "../repository";
import { createTenantDb, type PgPool, type TenantDb } from "./client";
import { createContentRepository } from "./contentPg";
import { createMembersPg } from "./membersPg";
import { createAuditPg } from "./auditPg";
import { createLeadsPg } from "./leadsPg";
import { createStaffPg } from "./staffPg";
import { createVisitsPg } from "./visitsPg";

/**
 * The whole `Repository`, assembled from the per-surface factories.
 *
 * Each factory returns `Pick<Repository, ...>` covering its own tables, so the
 * shape of this function is itself a check: if a method is added to the
 * interface and not implemented anywhere, the spread below stops satisfying
 * `Repository` and this file fails to compile. The SQLite implementation next
 * door has the same property, which is what makes "port a method, forget a
 * method" a build error rather than a runtime surprise.
 *
 * Tenant binding happens once, here. Every factory receives the same `TenantDb`,
 * whose `run()` opens a transaction and begins with `SET LOCAL
 * app.tenant_id = '<tenant>'`. No individual method sets the tenant itself, so
 * no method can forget to — which is the entire reason the RLS policy is
 * trustworthy.
 */
export function createPostgresRepository(pool: PgPool, tenantId: string): Repository {
  const db: TenantDb = createTenantDb(pool, tenantId);

  return {
    ...createMembersPg(db),
    ...createVisitsPg(db),
    ...createStaffPg(db),
    ...createAuditPg(db),
    ...createLeadsPg(db),
    // Content takes the pool because it composes its four sub-factories from a
    // `run` it derives itself; passing the shared helper keeps one code path.
    ...createContentRepository(pool, tenantId),
  };
}
