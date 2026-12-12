import type { MetadataRoute } from "next";
import { canonicalOrigin } from "@/lib/canonicalUrl";

/**
 * The sitemap.
 *
 * ## Why the origin comes from the request
 *
 * A sitemap is a list of ABSOLUTE URLs, and this deployment serves several gyms
 * from one build. A hard-coded origin would submit every gym's pages to the same
 * domain, which is worse than shipping no sitemap at all: gym B's real site would
 * never be indexed, and gym A would be credited with pages it does not own.
 *
 * `canonicalOrigin()` resolves the tenant's own domain from the request — the same
 * mechanism the tenant lookup uses.
 *
 * ## Why it has exactly one entry
 *
 * The marketing site is a single page whose sections (`#schedule`, `#pricing`,
 * `#contact`) are fragments, not routes: a crawler indexes the page, not the
 * fragment. The other routes are deliberately excluded:
 *
 *   - `/admin`, `/trainer` sit behind auth and answer a crawler with a redirect
 *     or a 401, which Search Console records as a soft 404;
 *   - `/checkin` is a public kiosk screen and already declares `noindex`;
 *   - `/401`, `/403`, `/404` are error pages.
 *
 * So the honest answer is one URL. Padding it with duplicate entries to look
 * substantial would be worse for the sites consuming it.
 */

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const origin = await canonicalOrigin();

  // Without a resolvable origin there is no valid sitemap: relative URLs are not
  // permitted in the format. Returning an empty list is correct — a sitemap of
  // relative URLs is rejected by every consumer.
  if (!origin) return [];

  return [
    {
      url: `${origin}/`,
      lastModified: new Date(),
      changeFrequency: "weekly",
      priority: 1,
    },
  ];
}
