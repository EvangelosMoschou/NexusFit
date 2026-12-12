import type { Repository } from "./repository";
import { DEFAULT_TENANT_ID } from "./tenant";
import { getPool } from "./postgres/pool";
import { createPostgresRepository } from "./postgres/repository";

export * from "./repository";
export * from "./types";

// One repository instance per tenant, cached so the wrapper is not rebuilt on
// every request.
const repositories = new Map<string, Repository>();

/**
 * Returns the data store for a tenant.
 *
 * Postgres is the only implementation. Each tenant gets a repository bound to
 * its own `tenant_id`, so a caller cannot accidentally reach another gym: every
 * method runs in a transaction that selects the tenant before touching a table,
 * and the row-level policy in `postgres/migrations/002_rls.sql` enforces the
 * boundary in the database rather than trusting 72 hand-written `WHERE` clauses.
 *
 * The instance is cached per tenant, so the binding is built once. It holds no
 * connection of its own — the shared pool is acquired per query — which is what
 * lets one process serve many gyms safely.
 */
export function getRepository(tenantId: string = DEFAULT_TENANT_ID): Repository {
  const existing = repositories.get(tenantId);
  if (existing) return existing;

  const repository = createPostgresRepository(getPool(), tenantId);
  repositories.set(tenantId, repository);
  return repository;
}

/**
 * Drops the cached repositories.
 *
 * Needed by tests that point a different database at the same tenant, and by a
 * graceful shutdown. Deliberately explicit: silently rebuilding on every call
 * would defeat the cache, and a stale repository after a DSN change is worse
 * than a restart.
 */
export function resetRepositoryCache(): void {
  repositories.clear();
}
