import { afterEach, describe, expect, it, vi } from "vitest";

// `canonicalOrigin()` reads Next's `headers()`, which is only valid inside a
// request scope. Mocking it lets each case present an exact Host header — which is
// the whole point: the Host header is attacker-controllable input.
const mockHeaders = vi.hoisted(() => ({ current: new Map<string, string>() }));

vi.mock("next/headers", () => ({
  headers: async () => ({
    get: (name: string) => mockHeaders.current.get(name.toLowerCase()) ?? null,
  }),
}));

const { canonicalOrigin, normalizeOriginHost } = await import("./canonicalUrl");

function withHeaders(map: Record<string, string>): void {
  mockHeaders.current = new Map(
    Object.entries(map).map(([key, value]) => [key.toLowerCase(), value])
  );
}

afterEach(() => {
  mockHeaders.current = new Map();
  vi.unstubAllEnvs();
});

describe("normalizeOriginHost", () => {
  it("accepts a real hostname", () => {
    expect(normalizeOriginHost("gym.example.com")).toBe("gym.example.com");
  });

  it("lower-cases and strips a port", () => {
    // A port makes it a different origin to some consumers, and canonical URLs
    // never need one.
    expect(normalizeOriginHost("GYM.Example.COM:3000")).toBe("gym.example.com");
  });

  it("takes the first entry from a comma-separated forwarded chain", () => {
    expect(normalizeOriginHost("gym.example.com, proxy.internal")).toBe("gym.example.com");
  });

  it.each([
    ["localhost", "localhost"],
    ["127.0.0.1:3000", "loopback"],
    ["10.0.0.5", "private IP"],
    ["192.168.1.10", "private IP"],
    ["[::1]", "IPv6 loopback"],
    ["", "empty"],
    ["not a host", "spaces"],
    ["evil.com/path", "a path"],
    ["-leading.example.com", "leading hyphen"],
    ["example", "no dot — not a public domain"],
  ])("rejects %s (%s)", (input) => {
    // These are never a legitimate canonical origin: an IP or a local name would
    // be published as the site's own URL, and a malformed one would be reflected
    // straight into <link rel=canonical>.
    expect(normalizeOriginHost(input)).toBeNull();
  });
});

describe("canonicalOrigin", () => {
  it("uses the request host, not the build-time constant", async () => {
    // The multi-tenant point: one build serves many domains, so the canonical
    // origin has to come from the request.
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://configured.example.com");
    withHeaders({ host: "gym-b.gr", "x-forwarded-proto": "https" });

    expect(await canonicalOrigin()).toBe("https://gym-b.gr");
  });

  it("honours x-forwarded-host behind a proxy", async () => {
    withHeaders({
      host: "internal-container",
      "x-forwarded-host": "gym-a.gr",
      "x-forwarded-proto": "https",
    });
    expect(await canonicalOrigin()).toBe("https://gym-a.gr");
  });

  it("defaults to https when no proto header is present", async () => {
    withHeaders({ host: "gym-a.gr" });
    expect(await canonicalOrigin()).toBe("https://gym-a.gr");
  });

  it("ignores a protocol-relative or scheme-bearing host", async () => {
    // A Host header carrying a scheme must not produce `https://https://…`.
    withHeaders({ host: "https://gym-a.gr" });
    expect(await canonicalOrigin()).toBeUndefined();
  });

  it("falls back to NEXT_PUBLIC_SITE_URL when the host is unusable", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://configured.example.com");
    withHeaders({ host: "localhost:3000" });
    expect(await canonicalOrigin()).toBe("https://configured.example.com");
  });

  it("normalises a configured URL that carries a path or trailing slash", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://configured.example.com/app/");
    withHeaders({});
    // Otherwise `/og.png` would resolve to `https://x/app//og.png`.
    expect(await canonicalOrigin()).toBe("https://configured.example.com");
  });

  it("returns undefined when nothing usable is configured", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "");
    withHeaders({ host: "127.0.0.1" });
    // Emitting relative URLs and letting Next warn is correct; inventing an
    // origin would silently publish a wrong canonical.
    expect(await canonicalOrigin()).toBeUndefined();
  });

  it("does not throw when headers() is unavailable", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://configured.example.com");
    mockHeaders.current = new Map();
    // Simulates a static export or a build-time call where there is no request.
    expect(await canonicalOrigin()).toBe("https://configured.example.com");
  });
});
