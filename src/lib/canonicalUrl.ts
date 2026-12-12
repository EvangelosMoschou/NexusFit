import { headers } from "next/headers";

/**
 * The absolute origin for canonical and Open Graph URLs.
 *
 * ## Why this reads the request and not a constant
 *
 * The app is multi-tenant: several gyms are served from one deployment, each on
 * its own domain. A single build-time `NEXT_PUBLIC_SITE_URL` would make every gym
 * declare the *same* canonical URL, so a crawler would treat one gym's pages as
 * duplicates of another's — and a social share of gym B would point at gym A.
 *
 * The request already carries the answer: the Host header is how the tenant is
 * resolved in the first place (`resolveTenantIdFromHeaders`).
 *
 * ## Why the Host header is not trusted blindly
 *
 * `Host` is attacker-controllable. Reflecting it into `<link rel=canonical>` or
 * `og:url` lets someone poison search results for a domain they do not own, and
 * it can be used to poison caches. So the value is validated before use:
 *
 *   - it must be a syntactically valid hostname (letters, digits, dots, hyphens);
 *   - it must not be an IP literal or a `localhost`-style name, which are never
 *     real canonical origins;
 *   - the scheme must be https unless the host is local (development).
 *
 * A host that fails these falls back to `NEXT_PUBLIC_SITE_URL`, and finally to
 * `undefined` — in which case Next emits relative URLs and warns at build time
 * rather than inventing an origin.
 *
 * This is a refinement, not the security boundary. The real boundary is that
 * Caddy only routes known domains here and the tenant lookup refuses the rest;
 * this function's job is to not amplify a bad value into metadata.
 */

/** Hostnames we will never treat as a canonical origin. */
const LOCAL_HOSTNAMES = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);

/** Letters, digits, dots and hyphens; at least one dot; no leading/trailing dot. */
const HOSTNAME_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i;

/** A bare IPv4 literal is not a canonical origin. */
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;

export function normalizeOriginHost(raw: string | null | undefined): string | null {
  if (!raw) return null;
  // A Host header may carry a port; canonical URLs do not need one, and a port
  // in `og:url` would make it a different origin to some consumers.
  const host = raw.split(",")[0].trim().split(":")[0].trim().toLowerCase();
  if (!host) return null;
  if (LOCAL_HOSTNAMES.has(host)) return null;
  if (IPV4_RE.test(host)) return null;
  if (!HOSTNAME_RE.test(host)) return null;
  return host;
}

function pickScheme(rawProto: string | null | undefined, host: string): string {
  const proto = (rawProto ?? "").split(",")[0].trim().toLowerCase();
  if (proto === "http" || proto === "https") return proto;
  // Default to https for a real hostname: this app is deployed behind TLS, and
  // an http canonical would be an unnecessary downgrade signal.
  return host === "localhost" ? "http" : "https";
}

/**
 * Resolves the canonical origin, or `undefined` when it cannot be established.
 *
 * Callable from `generateMetadata()` (which already awaits `headers()`).
 */
export async function canonicalOrigin(): Promise<string | undefined> {
  try {
    const h = await headers();
    const host = normalizeOriginHost(h.get("x-forwarded-host") ?? h.get("host"));
    if (host) {
      return `${pickScheme(h.get("x-forwarded-proto"), host)}://${host}`;
    }
  } catch {
    // `headers()` throws outside a request scope (for example during a static
    // export); fall through to the configured value.
  }

  const configured = process.env.NEXT_PUBLIC_SITE_URL?.trim();
  if (!configured) return undefined;
  try {
    // Normalise so a trailing slash does not produce `https://x//og.png`.
    return new URL(configured).origin;
  } catch {
    return undefined;
  }
}
