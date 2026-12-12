import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import { defaultGymConfig } from "@/config/gymConfig";
import { getRepository } from "@/lib/db";
import { resolveTenantIdFromHeaders } from "@/lib/tenants";
import { canonicalOrigin } from "@/lib/canonicalUrl";
import { GymConfigProvider } from "@/components/GymConfigProvider";
import type { GymConfig } from "@/types";

export const viewport: Viewport = {
  themeColor: "#181A20",
  width: "device-width",
  initialScale: 1,
};

async function loadTenantGymConfig(): Promise<GymConfig> {
  const reqHeaders = await headers();
  const tenantId = resolveTenantIdFromHeaders(reqHeaders);
  try {
    return await getRepository(tenantId).getGymConfig();
  } catch {
    return defaultGymConfig;
  }
}

export async function generateMetadata(): Promise<Metadata> {
  const config = await loadTenantGymConfig();
  // Per-request origin, so each gym declares its OWN canonical URL. A build-time
  // constant would make every tenant claim the same one, which is a duplicate-
  // content signal and points social cards at the wrong site.
  const origin = await canonicalOrigin();
  const title = `${config.gymName} | Σύγχρονο Γυμναστήριο & Ψηφιακός Βοηθός Προπόνησης`;
  const description = `${config.description} Εξατομικευμένη προπονητική καθοδήγηση και ομαδικά προγράμματα.`;

  return {
    metadataBase: origin ? new URL(origin) : undefined,
    title,
    description,
    alternates: origin ? { canonical: "/" } : undefined,
    manifest: "/manifest.webmanifest",
    icons: {
      icon: "/icons/icon.svg",
      apple: "/icons/icon.svg",
    },
    appleWebApp: {
      capable: true,
      statusBarStyle: "black-translucent",
      title: config.gymName,
    },
    keywords: [
      "γυμναστήριο",
      `γυμναστήριο ${config.city}`,
      "προπόνηση",
      "ψηφιακός προπονητής",
      "προπονητής",
      "πιλάτες",
      "γιόγκα",
      "πολεμικές τέχνες",
      "βάρη",
      "υπαίθρια προπόνηση",
      config.gymName,
      config.city,
    ],
    // Explicit indexing policy: the member and admin areas are behind auth and
    // only produce redirects and 401s for a crawler, which then shows up as soft
    // 404s in Search Console.
    robots: {
      index: true,
      follow: true,
      googleBot: { index: true, follow: true, "max-image-preview": "large" },
    },
    openGraph: {
      title: `${config.gymName} - Γυμναστήριο & Ψηφιακός Βοηθός`,
      description: config.tagline,
      type: "website",
      locale: "el_GR",
      siteName: config.gymName,
      // Absolute when the origin is known; `metadataBase` resolves the relative
      // path otherwise. 1200x630 is what every major consumer expects.
      url: origin ?? undefined,
      images: [
        {
          url: "/og.png",
          width: 1200,
          height: 630,
          alt: `${config.gymName} — Γυμναστήριο & Ψηφιακός Βοηθός Προπόνησης`,
        },
      ],
    },
    // Without a `twitter` block, X/Twitter shows a bare URL rather than a card;
    // it does not fall back to OpenGraph the way Slack and Facebook do.
    twitter: {
      card: "summary_large_image",
      title: `${config.gymName} - Γυμναστήριο & Ψηφιακός Βοηθός`,
      description: config.tagline,
      images: ["/og.png"],
    },
  };
}

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  const config = await loadTenantGymConfig();
  return (
    <html lang="el" className="dark">
      <head>
        <link rel="apple-touch-icon" href="/icons/icon.svg" />
        {/* Applies the saved preview theme before paint to avoid a flash.
            Omitted only when the build disables the preview with 0. */}
        {process.env.NEXT_PUBLIC_THEME_PREVIEW !== "0" && (
          <script
            dangerouslySetInnerHTML={{
              __html:
                "try{var q=new URLSearchParams(location.search).get('theme');var t=(q==='sand'||q==='volt'||q==='coastal')?q:localStorage.getItem('nexusfit_theme_preview');if(t==='sand'||t==='volt'||t==='coastal'){document.documentElement.setAttribute('data-theme',t)}}catch(e){}",
            }}
          />
        )}
      </head>
      <body className="bg-background text-foreground antialiased selection:bg-accent selection:text-accent-ink">
        <GymConfigProvider initialConfig={config}>{children}</GymConfigProvider>
      </body>
    </html>
  );
}
