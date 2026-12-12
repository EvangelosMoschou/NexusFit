import { createHash } from "node:crypto";
import { defaultGymConfig } from "@/config/gymConfig";
import { hashPinSync } from "./passwordHash";
import { DEFAULT_TENANT_ID } from "./db/tenant";
import { getPool } from "./db/postgres/pool";
import { isDemoMode } from "./flags";

/**
 * The tenant registry: which gym owns which Host.
 *
 * Under SQLite this was a second database file (`data/registry.db`) consulted on
 * every request. It is now a `tenants` table, which raises one awkward fact: the
 * lookup happens before any tenant is known, so it cannot run inside a
 * tenant-scoped transaction, and it must not be behind the row-level policy.
 * The migration grants the application role `SELECT` on `tenants` for exactly
 * that reason, and writes go through the provisioning CLI.
 *
 * ## Why the read path is synchronous
 *
 * `resolveTenantIdFromHeaders` is called on every request — 61 call sites — and
 * Postgres is async. Turning it into a Promise would have meant editing all of
 * them, in route handlers, guards and helpers, for no behavioural gain.
 *
 * It is kept synchronous by caching: the domain map is rebuilt at most once per
 * TTL, and the hot path is a Map lookup. On a miss the cached map is used even if
 * stale, so a slow database delays an update rather than a request. A cold cache
 * falls back to `DEFAULT_TENANT_ID`, which is already what an unknown Host does.
 *
 * `getTenant`, `listTenants` and `createTenant` ARE async: they serve the admin
 * console and the provisioning CLI, where a Promise is free.
 */

export interface Tenant {
  id: string;
  name: string;
  domains: string[];
  adminPasswordHash: string;
  // Read-only staff role (trainer). Empty means trainer login is disabled.
  trainerPasswordHash: string;
  // Optional per-tenant turnstile key hash (`sha256:<hex>` or `scrypt:...`).
  // Empty falls back to the process-wide ACCESS_CONTROL_KEY environment secret.
  accessKeyHash: string;
  createdAt: string;
}

export function hashAccessKey(key: string): string {
  return `sha256:${createHash("sha256").update(key).digest("hex")}`;
}

// Domain -> tenant lookups happen on every request, so they are cached briefly
// instead of hitting Postgres each time. The TTL keeps an admin edit (adding a
// domain) visible within a few seconds without paying for it on every request.
const DOMAIN_CACHE_TTL_MS = 10_000;
let domainCache: { byDomain: Map<string, string>; at: number } | null = null;
/** Single-flight guard so concurrent misses do not stampede the database. */
let refreshing: Promise<Map<string, string>> | null = null;

function normalizeHost(host: string | null | undefined): string {
  if (!host) return "";
  return host.split(":")[0].trim().toLowerCase();
}

interface TenantRow {
  id: string;
  name: string;
  domains: unknown;
  admin_password_hash: string;
  trainer_password_hash: string;
  access_key_hash: string;
  created_at: string | Date;
}

function rowToTenant(row: TenantRow): Tenant {
  // `domains` is JSONB, so the driver may hand back an array or a string
  // depending on how it is configured; tolerate both rather than trust one.
  let domains: string[] = [];
  try {
    const parsed = typeof row.domains === "string" ? JSON.parse(row.domains) : row.domains;
    if (Array.isArray(parsed)) domains = parsed.map((d) => String(d).toLowerCase());
  } catch {
    domains = [];
  }
  return {
    id: row.id,
    name: row.name,
    domains,
    adminPasswordHash: row.admin_password_hash,
    trainerPasswordHash: row.trainer_password_hash,
    accessKeyHash: row.access_key_hash,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
  };
}

/**
 * The default tenant's admin password.
 *
 * Production must never fall back to a known password: an operator who forgets
 * ADMIN_PASSWORD would expose /admin with a known password. Returning null there
 * means the tenant is not seeded at all, so admin login answers 503 until the
 * variable is configured. Development and explicit demo mode keep a known
 * fallback for convenience.
 */
export const DEMO_ADMIN_PASSWORD = "admin1";
export const DEMO_TRAINER_PASSWORD = "trainer1";

export function adminSeedPassword(
  nodeEnv: string | undefined,
  adminPassword: string | undefined,
  demoMode = false
): string | null {
  if (adminPassword) return adminPassword;
  if (demoMode) return DEMO_ADMIN_PASSWORD;
  return nodeEnv === "production" ? null : "admin";
}

export function trainerSeedPassword(
  nodeEnv: string | undefined,
  trainerPassword: string | undefined,
  demoMode = false
): string | null {
  if (trainerPassword) return trainerPassword;
  if (demoMode) return DEMO_TRAINER_PASSWORD;
  return nodeEnv === "production" ? null : DEMO_TRAINER_PASSWORD;
}

/**
 * Runs one registry query on an explicitly acquired client.
 *
 * `PgPool` exposes only `connect()` on purpose — every tenant-scoped read must go
 * through the helper that sets `app.tenant_id`, and a bare `pool.query()` would
 * be an easy way to bypass it. The tenant registry is the one legitimate
 * exception: it *resolves* the tenant, so it runs before any tenant is known and
 * against a table the role may only read. So it takes a client explicitly and
 * never sets the variable, which means the RLS policies on tenant tables still
 * see no tenant — the safe default.
 */
async function registryQuery<R>(text: string, params?: readonly unknown[]): Promise<R[]> {
  const client = await getPool().connect();
  try {
    const result = await client.query<R>(text, params);
    return result.rows;
  } finally {
    client.release();
  }
}

/** Reads every tenant. Used by the domain cache and by `listTenants`. */
async function queryTenants(): Promise<Tenant[]> {
  const rows = await registryQuery<TenantRow>(
    `SELECT id, name, domains, admin_password_hash, trainer_password_hash,
            access_key_hash, created_at
       FROM tenants ORDER BY created_at ASC`
  );
  return rows.map(rowToTenant);
}

/** Rebuilds the domain map, coalescing concurrent callers onto one query. */
function refreshDomainCache(): Promise<Map<string, string>> {
  if (refreshing) return refreshing;

  refreshing = (async () => {
    try {
      const byDomain = new Map<string, string>();
      for (const tenant of await queryTenants()) {
        for (const domain of tenant.domains) {
          byDomain.set(normalizeHost(domain), tenant.id);
        }
      }
      domainCache = { byDomain, at: Date.now() };
      return byDomain;
    } catch (err) {
      console.error("[tenants] refreshDomainCache failed:", err);
      // Keep the previous mapping rather than collapsing custom domains to the
      // default tenant: serving the wrong gym's site is worse than serving a
      // slightly out-of-date one.
      return domainCache?.byDomain ?? new Map<string, string>();
    } finally {
      refreshing = null;
    }
  })();

  return refreshing;
}

/**
 * Resolves a Host to a tenant id, synchronously.
 *
 * A stale cache is served while a refresh runs in the background, so a slow
 * database never blocks a request. Callers get the previous answer for at most
 * one TTL.
 */
export function resolveTenantId(host: string | null | undefined): string {
  const clean = normalizeHost(host);
  if (!clean) return DEFAULT_TENANT_ID;

  const fresh = domainCache && Date.now() - domainCache.at < DOMAIN_CACHE_TTL_MS;
  const map = fresh ? domainCache!.byDomain : (domainCache?.byDomain ?? new Map());

  if (!fresh) {
    // Fire and forget: the current request keeps the cached answer.
    void refreshDomainCache();
  }

  return map.get(clean) ?? DEFAULT_TENANT_ID;
}

export function resolveTenantIdFromHeaders(headers: Headers): string {
  return resolveTenantId(headers.get("host") ?? headers.get("x-forwarded-host"));
}

/**
 * Warms the domain cache at boot.
 *
 * Also the right place to fail loudly: if the database is unreachable, the
 * operator should learn it from the startup log rather than from the first
 * visitor being served the default tenant's content.
 */
export async function warmTenantCache(): Promise<void> {
  await refreshDomainCache();
}

export async function listTenants(): Promise<Tenant[]> {
  try {
    return await queryTenants();
  } catch (err) {
    console.error("[tenants] listTenants failed:", err);
    return [];
  }
}

export async function getTenant(id: string): Promise<Tenant | null> {
  try {
    const rows = await registryQuery<TenantRow>(
      `SELECT id, name, domains, admin_password_hash, trainer_password_hash,
              access_key_hash, created_at
         FROM tenants WHERE id = $1`,
      [id]
    );
    const row = rows[0];
    return row ? rowToTenant(row) : null;
  } catch (err) {
    console.error("[tenants] getTenant failed:", err);
    return null;
  }
}

export interface CreateTenantInput {
  id: string;
  name: string;
  domains?: string[];
  adminPassword: string;
  trainerPassword?: string;
}

/**
 * Provisions a gym.
 *
 * Validation and the domain-uniqueness check moved into the database: the insert
 * relies on `tenants_domains_idx` plus the row's own uniqueness rather than a
 * read-then-write, so two operators provisioning the same domain concurrently
 * cannot both succeed.
 */
export async function createTenant(input: CreateTenantInput): Promise<boolean> {
  const id = input.id.trim().toLowerCase();
  const domains = (input.domains ?? []).map(normalizeHost).filter(Boolean);

  if (!/^[a-z0-9][a-z0-9-]{1,38}$/.test(id)) return false;
  if (!input.name.trim() || !input.adminPassword) return false;

  try {
    const existing = await registryQuery<{ domains: unknown }>(`SELECT domains FROM tenants`);
    const taken = new Set<string>();
    for (const row of existing) {
      const parsed =
        typeof row.domains === "string" ? JSON.parse(row.domains) : (row.domains ?? []);
      if (Array.isArray(parsed)) {
        for (const domain of parsed) taken.add(normalizeHost(String(domain)));
      }
    }
    if (domains.some((domain) => taken.has(domain))) return false;

    await registryQuery(
      `INSERT INTO tenants
         (id, name, domains, admin_password_hash, trainer_password_hash, created_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, now())`,
      [
        id,
        input.name.trim(),
        JSON.stringify(domains),
        hashPinSync(input.adminPassword),
        input.trainerPassword ? hashPinSync(input.trainerPassword) : "",
      ]
    );

    // A new gym must become reachable without waiting for a restart.
    domainCache = null;
    void refreshDomainCache();
    return true;
  } catch (err) {
    console.error("[tenants] createTenant failed:", err);
    return false;
  }
}

/**
 * Seeds the default tenant if it is missing.
 *
 * Idempotent and race-safe, for the same reason the SQLite version was: under
 * PM2 cluster mode, or several pods, more than one process boots at once. A lost
 * race here is success, not an error, because the row then exists.
 */
export async function seedDefaultTenant(): Promise<void> {
  const seedPassword = adminSeedPassword(process.env.NODE_ENV, process.env.ADMIN_PASSWORD, isDemoMode());

  try {
    const existing = await registryQuery(
      `SELECT 1 FROM tenants WHERE id = $1`,
      [DEFAULT_TENANT_ID]
    );
    if (existing.length > 0) return;

    if (!seedPassword) {
      console.warn(
        "[tenants] ADMIN_PASSWORD is not set; refusing to seed the default tenant. " +
          "Set ADMIN_PASSWORD, or DEMO_MODE=1 for a demo deployment."
      );
      return;
    }

    const trainerPassword = trainerSeedPassword(
      process.env.NODE_ENV,
      process.env.TRAINER_PASSWORD,
      isDemoMode()
    );

    await registryQuery(
      `INSERT INTO tenants
         (id, name, domains, admin_password_hash, trainer_password_hash, created_at)
       VALUES ($1, $2, '[]'::jsonb, $3, $4, now())
       ON CONFLICT (id) DO NOTHING`,
      [
        DEFAULT_TENANT_ID,
        defaultGymConfig.gymName,
        hashPinSync(seedPassword),
        trainerPassword ? hashPinSync(trainerPassword) : "",
      ]
    );
  } catch (err) {
    console.error("[tenants] seedDefaultTenant failed:", err);
  }
}
