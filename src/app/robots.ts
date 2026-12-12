import type { MetadataRoute } from "next";
import { canonicalOrigin } from "@/lib/canonicalUrl";

/**
 * `robots.txt`.
 *
 * Per-tenant like the sitemap: the `Sitemap:` line must point at the domain this
 * request arrived on, or gym B would advertise gym A's sitemap to a crawler and
 * neither would be indexed correctly.
 *
 * The disallowed paths are the ones that are either authenticated or meaningless
 * to a crawler. Disallowing them is not a security control — the routes enforce
 * their own auth — it stops a crawler from filling a site's index with redirects
 * and 401s, which is how soft 404s accumulate.
 */

const DISALLOW = [
  "/admin",
  "/trainer",
  "/api/",
  "/checkin", // public kiosk screen, and it already sends `noindex`
  "/401",
  "/403",
  "/404",
];

export default async function robots(): Promise<MetadataRoute.Robots> {
  const origin = await canonicalOrigin();

  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        disallow: DISALLOW,
      },
    ],
    // Omitted rather than relative when the origin is unknown: a `Sitemap:` line
    // must be absolute, and a broken one is worse than none.
    sitemap: origin ? [`${origin}/sitemap.xml`] : undefined,
    host: origin ?? undefined,
  };
}
