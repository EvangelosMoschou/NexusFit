#!/usr/bin/env node
// Generates `public/og.png`, the social-preview card (1200x630).
//
// WHY A COMMITTED PNG AND NOT A GENERATED-AT-REQUEST IMAGE
//
// Next can render a dynamic OG image with `next/og` (satori), and a per-tenant
// card would be nicer. Two things ruled it out here:
//
//   1. Satori ships with no font that covers Greek, and the obvious fix — reading
//      a font off the host — is exactly the kind of thing that works on a
//      developer machine and fails inside an Alpine container that has no
//      fontconfig at all. Rendering the card at BUILD time on a host whose fonts
//      are known is the only version that cannot silently regress.
//   2. The card is the one piece of metadata that does not need to be per-tenant.
//      The title, description and keywords already are; a crawler reads those, and
//      a shared neutral card is honest about what the software is.
//
// If per-gym cards are ever wanted, the font must be vendored into the repository
// and passed to satori explicitly — do not rely on the container's fonts.
//
// Run: node scripts/generate-og.mjs

import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "public", "og.png");

// The dark theme's tokens, read from src/app/globals.css.
const BG = "#181A20";
const INK = "#F3F4F6";
const MUTED = "#A5ADC1";
const ACCENT = "#38BDF8";

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <linearGradient id="glow" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="${ACCENT}" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="${ACCENT}" stop-opacity="0"/>
    </linearGradient>
  </defs>

  <rect width="1200" height="630" fill="${BG}"/>
  <circle cx="1080" cy="120" r="340" fill="url(#glow)"/>

  <!-- Accent rule: a visual anchor so the card reads as branded at thumbnail size. -->
  <rect x="80" y="196" width="96" height="8" rx="4" fill="${ACCENT}"/>

  <text x="80" y="308" font-family="DejaVu Sans, sans-serif" font-size="96"
        font-weight="bold" fill="${INK}" letter-spacing="-2">NEXUSFIT</text>

  <text x="80" y="382" font-family="DejaVu Sans, sans-serif" font-size="40"
        fill="${MUTED}">Γυμναστήριο &amp; Ψηφιακός Βοηθός Προπόνησης</text>

  <text x="80" y="512" font-family="DejaVu Sans, sans-serif" font-size="26"
        fill="${MUTED}" opacity="0.75">Πρόγραμμα · Πρόοδος · Πρόσβαση</text>

  <rect x="80" y="556" width="1040" height="2" fill="${ACCENT}" opacity="0.25"/>
</svg>`;

const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();

// A 1200x630 PNG of flat colour and text should stay far under this; a jump would
// mean the font fallback silently produced something unexpected.
if (png.byteLength > 300 * 1024) {
  throw new Error(`og.png is unexpectedly large (${png.byteLength} bytes).`);
}

writeFileSync(OUT, png);
console.log(`wrote public/og.png (${png.byteLength} bytes, 1200x630)`);
