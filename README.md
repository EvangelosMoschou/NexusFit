# NexusFit

**A white-label gym platform for "Nexus Athletics": marketing landing page + member portal + admin CMS + an AI workout copilot, in one self-hosted Next.js app.**

NexusFit is built as a sellable template for gym owners. The commercial model is
simple: the owner gets a fast, modern, fully-featured website for free, and upsells
the **NexusFit AI Copilot** tier — a paid add-on that generates personalized weekly
training splits (Push/Pull/Legs, Upper/Lower, Full Body) adapted to the member's goal,
experience, schedule and injuries.

Everything is in Greek, mobile-first, offline-capable, and driven by a single
admin-editable configuration object, so the same codebase can be re-branded for
another gym without touching components.

> **Interactive demo:** [evangelosmoschou.github.io/NexusFit](https://evangelosmoschou.github.io/NexusFit/)
> — a browser-only build of the landing page, member portal and AI workout engine.
> It replaces `/api/*` with an in-browser mock and keeps data in `localStorage`
> (`site/src/mockApi.ts`); it is not a hosted instance of the real app.

---

## Quick start

Requires **Node.js 26+** and a reachable **Postgres** database (`DATABASE_URL`).
There is no embedded database and no local file to create:

```bash
npm ci
npm run db:migrate     # apply the schema; needs a privileged DATABASE_URL
npm run tenant:create -- default "My Gym" localhost 'a-real-password'
npm run dev            # http://localhost:3000
```

The `tenant:create` step is not optional on a fresh database: migrations create
the tables, but nothing creates a tenant row, and without one every host resolves
to `default`, which does not exist, so admin login answers `503`. See
[Multi-tenancy](#multi-tenancy-many-gyms-one-deployment) for why.

Open `/admin` with the password you passed above. The demo members (`NX-8492` /
PIN `1234`) are not seeded into a real database — they exist in the test suite and
in the browser-only demo, and the `DEMO_MODE` seeding path is not currently wired
into the boot sequence.

```bash
npm test                   # 881 tests / 64 files; no database server needed
npm run check:docs         # docs-vs-code drift
npm run db:migrate:status  # list applied and pending migrations
npm run test:postgres  # verify the deployment wiring against a real Postgres
npm run docker:up          # production stack (needs deploy/.env — see Deployment)
```

Everything below is the full reference: features, architecture, env vars, API,
security and deployment.

---

## Table of Contents

- [Quick start](#quick-start)
- [Feature Highlights](#feature-highlights)
- [Tech Stack](#tech-stack)
- [Architecture Overview](#architecture-overview)
- [Project Structure](#project-structure)
- [Getting Started](#getting-started)
- [Environment Variables](#environment-variables)
- [Data Layer (Postgres)](#data-layer-postgres)
- [API Reference](#api-reference)
- [The AI Subsystem](#the-ai-subsystem)
- [White-label Configuration](#white-label-configuration)
- [Multi-tenancy (many gyms, one deployment)](#multi-tenancy-many-gyms-one-deployment)
- [Offline / Lite Mode](#offline--lite-mode)
- [Security](#security)
- [Testing](#testing)
- [Deployment](#deployment)
- [Known Gaps & Roadmap](#known-gaps--roadmap)
- [License](#license)

---

## Feature Highlights

**Public landing page**
- Hero, facilities showcase, weekly class timetable (day filters), pricing tiers
  (Standard vs. All-Access + AI Copilot), expanding FAQ, lead/booking form, footer.
- **Announcements** section for closures, cancelled classes and last-minute changes.
  It is hidden when there are none and is edited from the admin console.
- **Exercise library** before the contact form: searchable cards with muscle
  group, equipment and difficulty, served from the local exercise database.
- **Photo gallery**: the admin uploads gym photos and they appear in a lightbox
  gallery after the facilities section.
- **Location & map**: editable street address and coordinates, an always-loaded
  OpenStreetMap embed and a **«Πώς θα έρθω»** button that opens Google Maps on
  Android/desktop or Apple Maps on Apple mobile devices, starting from the
  visitor's current location. The template ships with White Tower, Thessaloniki
  (`Λεωφόρος Νίκης 1`, `40.62630, 22.94850`).
- **Premium-only live occupancy badge**: members with the premium
  (`has_ai_access`) tier see how many people are inside and the capacity,
  refreshed every minute. Standard members, visitors and expired subscriptions
  get a lock instead of the numbers.
- **Premium occupancy forecast**: day tabs (Monday–Sunday) with average people
  per hour over the last 8 weeks, plus quietest/busiest hours, so premium
  members can plan ahead. Staff see the same chart in Occupancy. Demo mode seeds
  historical visits so the bars are visible immediately.
- Ctrl/Cmd+K **command palette** (`SearchModal`) that searches the exercise database.
- GDPR **cookie consent banner** + Terms/Privacy **legal modals**.
- **PWA**: installable, web manifest, install prompt, scroll progress bar, back-to-top.
- UTM parameter capture into `sessionStorage` for campaign attribution.

**Member portal** (after member-code + PIN login)
- Four stat cards, tabs for **Active Split**, plan **history**, **weight logs**, and
  **today's classes**.
- **AI Workout Wizard** — 4 steps (goal → experience/frequency → injuries → duration)
  that produces a full weekly plan with sets, reps, RPE, rest times, warm-up protocol
  and a cardio recommendation.
- **Check-in / «Τέλος προπόνησης»** that feeds the live occupancy count, from the
  portal or from a tablet at the entrance (`/checkin`). An activity heartbeat and
  weight logs keep an open visit alive; idle visits close automatically after a
  configurable window (default 60 minutes, `0` disables it).
- **In-app notifications** in the profile dropdown: subscription expiry, gym
  announcements and schedule updates, with unread badges and mark-as-read. They
  are derived idempotently from the member's state and the current config, so
  existing announcements/schedules appear without a migration.
- **Access control**: a rotating signed QR (90 seconds) in the member portal and
  a device-authenticated scanner endpoint with explicit `in`/`out` direction.
  Anti-passback blocks a second entry while inside and rejects exit without
  entry. Re-entry cooldown defaults to **0** (humans may need to step out), but
  duplicate entries and quick exit→re-enter events are tracked; more than one in
  a rolling 7 days raises an admin alarm. Staff can always override at the desk.
- **Subscription gating**: occupancy, capacity and the forecast require the
  **premium** tier (`has_ai_access`). Any active standard subscription can still
  check in/out and see its own 30-day visit count, but not the aggregate. Expired
  members can log in and close an open visit, but cannot check in.
- **Manual Workout Builder** for members who want to hand-craft a plan.
- **AI Coach chat modal** for questions about exercises, substitutions, sets/reps
  and nutrition.
- Per-exercise **weight logger** with progressive-overload history.
- A **Code 39 barcode** of the member code on the access card.
- Print/PDF export and copy-to-clipboard of any plan.

**Admin console** (`/admin`, 11 tabs)
- **Leads** — list inquiries and move them through `pending → contacted → registered`.
- **Members** — create/update/delete members, toggle their AI-pass tier, search by
  name/code/email, and open a profile with the barcode and saved-plan history.
  Members with an access alarm get a **Προσοχή** badge. Deleting a member is the
  full GDPR erasure path (plans, visits, matching leads).
- **Occupancy** — live count, who is inside, checkout at the desk and recent visits.
  Capacity, idle auto-checkout and access cooldown are edited in **Info**.
- **Access** — weekly anomaly tracker: duplicate check-ins and quick exit→re-entry
  (within 30 minutes), with an alarm above one event per rolling 7 days and a
  direct link to the member profile.
- **Staff** — create multiple named admins or trainers, set trainer permissions,
  reset passwords, deactivate accounts and permanently delete them (GDPR). The
  deleted account's audit history is anonymized, not destroyed.
- **Audit log** — append-only history of staff/admin logins and writes with
  actor, action, entity, details, IP and 12-month retention. Filter by action or
  entity and paginate.
- **Announcements** — publish, edit or remove the notices shown on the landing page.
- **Photos** — upload, preview and delete gallery images (JPG/PNG/WebP/AVIF).
- **Pricing / Schedule / Info** — each edits one slice of the live gym config, which
  immediately propagates to the public site. **Info** also contains the street
  address, phone and map coordinates.

**Trainer area** (`/trainer`, permission-based)
- Staff trainer accounts sign in with email + password. Their tabs and actions are
  controlled by permissions: `members_view`, `occupancy_view`, `occupancy_manage`,
  `announcements_manage`, `schedule_manage`.
- The legacy shared `TRAINER_PASSWORD` still works as a fallback with the original
  capabilities. The server enforces every permission; hiding a tab is not the
  security boundary.
- The fallback `ADMIN_PASSWORD` remains an owner/recovery credential; staff admin
  accounts are managed from **Admin → Προσωπικό**.

**Resilience**
- Deterministic **local AI fallback** — the coach still answers with zero network and
  zero token cost.
- **Lite Mode** — an ultra-light, zero-bandwidth gym-floor view that auto-engages on
  2G / slow-3G / offline connections (or via a manual toggle).

---

## Tech Stack

| Layer | Choice |
|---|---|
| Framework | **Next.js 16.4.6** (App Router, React Server Components, Turbopack, `output: "standalone"`) |
| UI | **React 19.3**, **TailwindCSS 4.3** (CSS-first `@theme`, no JS config), **lucide-react** icons |
| Language | **TypeScript 7** compiler (`tsc` is the native port) over the TypeScript 6.0 API package that `typescript-eslint` still requires — see [Toolchain notes](#toolchain-notes) |
| Database | **Postgres** via `pg` — one shared database, tenants separated by Row Level Security |
| AI | **Google Gemini** (`gemini-2.0-flash-lite`) with a local deterministic fallback |
| Testing | **Vitest 5** (Node environment) |
| Demo | **Vite 8** static build with an in-browser mock API (GitHub Pages) |
| Lint | ESLint 10 + `eslint-config-next` (flat config, `eslint.config.mjs`) |
| Runtime | **Node.js 26** (Docker image is `node:26-alpine`) |

There are only **six** runtime dependencies (`next`, `react`, `react-dom`,
`lucide-react`, `qrcode.react`, `pg`). No ORM, no auth library, no state
manager, no CSS-in-JS — the whole platform is deliberately dependency-light and
self-hostable. `pg` is the one the Postgres migration added, and it is used
directly rather than through an ORM, so the SQL in
`src/lib/db/postgres/` is the whole data layer.

### Toolchain notes

Three toolchain details look unusual on purpose; changing them without the
follow-up described here breaks the build.

- **`.npmrc` sets `legacy-peer-deps=true`.** ESLint 10 is installed, but the
  three plugins `eslint-config-next` pulls in (`eslint-plugin-jsx-a11y`,
  `eslint-plugin-react`, `eslint-plugin-import`) still declare a peer range that
  stops at ESLint 9, and none of them has published a release that accepts 10.
  They do run correctly on ESLint 10 — `eslint .` reports the same files,
  messages and rule ids on 9.39.5 and 10.15.0 — so the setting only silences a
  stale metadata check. It also switches off npm's peer validation for the whole
  tree, so remove it as soon as all three plugins ship ESLint 10 support (the
  comment in `.npmrc` carries the upstream links).
- **TypeScript runs side-by-side.** The `typescript` package is
  `@typescript/typescript6` (the last release with a JavaScript compiler API)
  because `typescript-eslint` refuses to load against the TypeScript 7 native
  compiler. `@typescript/native` is an npm alias for `typescript@7`, and it is
  what provides the `tsc` binary, so `npm run typecheck` uses TypeScript 7.
  This is the arrangement Microsoft documents in the TypeScript 7 release notes.
  Collapse both aliases into a plain `typescript@^7` dependency once
  [typescript-eslint supports TS 7.1+](https://github.com/typescript-eslint/typescript-eslint/issues/10940).
- **Tailwind is CSS-first.** There is no `tailwind.config.ts`; the palette,
  radii and content sources live in `src/app/globals.css` (`@theme`, `@source`)
  and PostCSS uses `@tailwindcss/postcss`. The demo under `site/` imports the
  same stylesheet.

---

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────────────┐
│  Browser                                                            │
│                                                                     │
│  src/app/page.tsx  ── one client entry, three modes:                │
│    ├─ Public landing page       (not logged in)                     │
│    ├─ MemberPortalPage          (logged in, full dashboard)         │
│    └─ GymFloorLiteMode          (logged in, slow/offline network)   │
│                                                                     │
│  Heavy modals are code-split via next/dynamic (ssr: false).         │
│  Client persistence: localStorage + cookies (src/lib/storage.ts,    │
│  src/lib/auth.ts). Server persistence: POST /api/member/workouts.   │
└─────────────────────────────────────────────────────────────────────┘
                │  fetch (JSON, { success, ... } envelope)
                ▼
┌─────────────────────────────────────────────────────────────────────┐
│  Next.js Route Handlers  (src/app/api/**)                           │
│                                                                     │
│  Public:  /api/config · /api/floor-plan · /api/leads ·              │
│           /api/auth/member · /api/member/workouts · /api/health     │
│  Admin:   /api/admin/{auth,config,floor-plan,leads,members}         │
│           └─ wrapped by adminRoute() → SHA-256 cookie guard         │
└─────────────────────────────────────────────────────────────────────┘
                │
                ▼
┌─────────────────────────────────────────────────────────────────────┐
│  getRepository(tenantId) → Postgres repository (src/lib/db/)        │
│  One Repository per tenant, cached in a Map. Every method runs      │
│  in one transaction starting SET LOCAL ROLE + app.tenant_id.        │
│  Tables: members · workout_plans · visits · audit_log · media …     │
│  DB:     Postgres via pg — one shared database; the row policy      │
│          in 002_rls.sql keeps one gym's rows out of another's.      │
└─────────────────────────────────────────────────────────────────────┘
```

**Data flow for a generated plan:** the browser's `aiWorkoutEngine` builds the plan
deterministically (no server round-trip) → it is stored locally via `storage.ts` /
`auth.ts` → if the member is logged in it is also `POST`ed to `/api/member/workouts`
for server-side persistence. The plan's JSON is stored verbatim in `plan_json`, so the
stored shape always matches `GeneratedWorkoutPlan`.

---

## Project Structure

```
NexusFit/
├── README.md                     ← you are here
├── LICENSE                       GNU AGPL-3.0
├── NOTICE                        Commercial licensing & trademark notice
├── SECURITY.md                   Vulnerability disclosure + response policy
├── package.json                  Scripts & the six runtime deps
├── next.config.ts                Standalone output, security headers, lucide tree-shaking
├── src/app/globals.css           Tailwind 4 entry + CSS-variable theme tokens (charcoal / sky-cyan default)
├── vitest.config.ts              Node env, "@" → src alias
├── eslint.config.mjs             eslint-config-next + jsx-a11y + prettier
├── tsconfig.json
├── .gitleaks.toml                Secret-scanning rules and allowlists
│
├── public/
│   ├── icons/icon.svg
│   └── .well-known/security.txt  RFC 9116 contact (replace the placeholders)
│
├── deploy/                       Production assets (see Deployment)
│   ├── Dockerfile                Multi-stage node:26-alpine → runner + backup target
│   ├── docker-compose.yml        postgres + migrate + app + Caddy + backup + retention
│   ├── postgres/init-app-role.sh First-boot creation of the nexusfit_app login
│   ├── migrate.mjs               One-shot entrypoint: resolves the privileged DSN
│   ├── Caddyfile                 TLS reverse proxy
│   ├── ecosystem.config.js       PM2 cluster config
│   ├── backup.mjs                pg_dump -Fc archives (runs in the backup sidecar)
│   ├── backup-db.sh              Cron alternative for non-Docker hosts
│   ├── start.sh                  Bare-metal setup: migrate, then build, then start
│   ├── .env.production.example
│   ├── DEPLOYMENT_GUIDE.md
│   ├── HETZNER.md                Step-by-step VPS notes
│   └── PROJECT_FILES_CHECKLIST.txt
│
├── docs/
│   ├── README.md                 Docs index
│   ├── CI.md                     Gitea/Forgejo Actions pipeline + runner setup
│   ├── MONITORING.md             Uptime / 401-probe / log rotation / backups
│   ├── security/                 Disclosure policy + supply-chain gates
│   │   ├── README.md             Standards map and pre-deploy checklist
│   │   └── supply-chain.md       Gitleaks · Semgrep · CodeQL · Trivy · SBOM
│   ├── features/                 Feature design docs
│   │   ├── gym-floor-plan.md     Portable gym floor-plan module: design + plan
│   │   └── postgres-kubernetes-design.md   The Postgres tenancy design (proposal)
│   └── 50_RULES_WEBSITE_CHECKLIST.txt  30 anti-patterns + 20 essential features
│
├── scripts/
│   ├── migrate.mjs               Apply Postgres migrations (npm run db:migrate)
│   ├── create-tenant.mjs         Tenant provisioning CLI (npm run tenant:create)
│   ├── set-tenant-password.mjs   Rotate admin/trainer passwords (npm run tenant:password)
│   ├── check-dependency-overrides.mjs  Guard the npm `overrides` pin (CI step)
│   └── check-docs-drift.mjs      Docs-vs-code drift check (npm run check:docs)
│
├── site/                         Static interactive demo (Vite → GitHub Pages)
│   ├── src/                      Demo shell + in-browser mock API
│   ├── vite.config.mts
│   └── index.html
│
├── .github/workflows/            pages.yml (demo → Pages), codeql.yml, security.yml
├── .gitea/workflows/ci.yml       Primary CI: audit · lint · typecheck · test · demo · build
│
└── src/
    ├── app/
    │   ├── layout.tsx            Root layout, per-tenant SSR config/metadata, dark theme
    │   ├── manifest.webmanifest/route.ts  Dynamic per-tenant PWA manifest
    │   ├── page.tsx              Client entry: landing ⇄ portal ⇄ lite mode
    │   ├── admin/page.tsx        Admin console (login + 11 tabs)
    │   ├── checkin/page.tsx      Entrance tablet (PIN check-in/out)
    │   ├── trainer/page.tsx      Permission-based staff area
    │   ├── error.tsx loading.tsx App Router error and loading boundaries
    │   ├── not-found.tsx         404
    │   ├── 401/ 403/ 404/        Status pages
    │   ├── globals.css
    │   └── api/**/route.ts       REST handlers (see API Reference)
    │
    ├── components/
    │   ├── Navbar Hero Facilities Timetable Pricing FAQ LeadBooking
    │   ├── Footer CookieBanner LegalModal SearchModal
    │   ├── ScrollTopButton ScrollProgressBar FloatingContact PWAInstallPrompt
    │   ├── WeightLoggerInput.tsx
    │   ├── admin/      LeadsTab · MembersTab · MemberDetailModal · OccupancyTab ·
    │   │               AccessTab · StaffTab · AuditTab · AnnouncementsTab ·
    │   │               MediaTab · PricingTab · ScheduleTab · InfoTab
    │   ├── ai/         WorkoutWizard · WorkoutDisplay · AICoachChatModal
    │   ├── auth/       LoginModal
    │   ├── dashboard/  MemberPortalPage · GymFloorLiteMode
    │   ├── member/     MemberSessionsCard (active devices / revoke)
    │   ├── status/     StatusPage (401 / 403 / 404 shell)
    │   ├── trainer/    TrainerDashboard · TrainerMemberList
    │   └── workout/    ManualWorkoutBuilderModal
    │
    ├── config/gymConfig.ts       defaultGymConfig — the white-label source of truth
    ├── data/exercisesData.ts     23 exercises (GR/EN names, muscle group, injury risks)
    ├── lib/                      Business logic & data access (see below)
    ├── modules/                  Portable, dependency-free add-ons
    │   └── gym-floor-plan/       Grid floor plan: types · model · render · tests · README
    ├── proxy.ts                  CSRF guard for mutating /api/* requests
    └── types/
        └── index.ts              All shared TypeScript types
```

**`src/lib/` at a glance**

| File | Responsibility |
|---|---|
| `db/` | The storage seam. `repository.ts` is the async `Repository` interface (76 methods), `types.ts` holds the row/transport types, and `index.ts` is `getRepository(tenantId)` — a per-tenant repository cache. `db/postgres/` is the only implementation: `client.ts` (the tenant-scoped transaction, `SET LOCAL ROLE` + `set_config('app.tenant_id')`, and the driver-boundary normalisers), `pool.ts` (the one shared `pg` pool), `repository.ts` (assembles the whole `Repository` from the per-surface factories), and the factories themselves — `membersPg`, `visitsPg`, `staffPg`, `auditPg`, `leadsPg`, `configPg`, `contentPg`, `floorPlanPg`, `mediaPg`. Each factory returns a `Pick<Repository, …>`, so a method added to the interface and implemented nowhere is a compile error. `db/postgres/migrations/` holds the schema. |
| `canonicalUrl.ts` | Resolves the absolute origin for canonical and Open Graph URLs **from the request Host**, so each tenant declares its own. Validates the host (rejects IP literals, `localhost`, malformed values) because a reflected `Host` header would let someone poison another domain's search results; falls back to `NEXT_PUBLIC_SITE_URL`. |
| `images.ts` | Server-side image normalisation for **profile pictures only**: bounds to 512 px, re-encodes to JPEG, applies EXIF orientation and then strips the metadata — including the GPS coordinates a phone photo carries. Venue gallery photos are deliberately left at full resolution, because they are shown at full width. |
| `tenants.ts` | Tenant registry (the `tenants` table), host → tenant resolution with a 10-second cache, tenant creation. The read path stays synchronous because it answers from that cache — see [Multi-tenancy](#multi-tenancy-many-gyms-one-deployment). |
| `subscription.ts` | Subscription/tier gating: active flag plus a date comparison, so an expired plan loses premium features. |
| `memberNotifications.ts` | Idempotent in-app notification generation (expiry, announcements, schedule) with `dedupe_key` hashing. |
| `accessEvents.ts` | Duplicate-entry and quick-re-entry anomaly detection for the weekly access alarm. |
| `visitActivity.ts` | Heartbeat that keeps a member's open visit alive; ignored when the member is not checked in. |
| `occupancyAnalytics.ts` | Weekday/hour bucketing of visits into the occupancy forecast (averages, quietest/busiest hours). |
| `aiWorkoutEngine.ts` | Deterministic plan generator: split-by-frequency, goal-driven sets/reps/RPE/rest, injury-safe exercise selection. |
| `aiAgentChat.ts` | Zero-cost local chat engine (injury/alternative/nutrition/sets-reps intents). |
| `aiSafetyHarness.ts` | Pre-flight persona-lock, out-of-scope & medical/steroid red-flag filters, trusted-domain list, system-prompt builder. |
| `api.ts` | `adminRoute()` / `trainerRoute()` — tenant-aware auth + permission guards and a consistent error envelope. |
| `audit.ts` / `auditActions.ts` | Best-effort audit writer, actor normalization, action/entity labels. |
| `session.ts` | HMAC-SHA256 signing/verification of member, legacy trainer and staff session cookies (`SESSION_SECRET`). Member tokens carry a session id and absolute expiry. |
| `memberSessions.ts` | Server-side member sessions: SHA-256 session-id storage, idle/absolute timeout, touch throttling, per-session revocation and logout-all. |
| `sameOrigin.ts` | CSRF helper behind `src/proxy.ts`: mutating-method detection and `Origin`-vs-host comparison for `/api/*`. |
| `geminiModel.ts` | Resolves and validates the `GEMINI_MODEL` id (it becomes a URL path segment) and builds the Gemini `generateContent` endpoint. |
| `adminAuth.ts` | Legacy SHA-256 admin session cookie (`ADMIN_PASSWORD`-derived). |
| `staffAuth.ts` | Named staff accounts: DB-checked sessions, login, permissions, password-hash binding. |
| `trainerAuth.ts` | Legacy shared trainer login and the restricted trainer role (view members/occupancy, desk check-in). |
| `staffPermissions.ts` | Permission keys, defaults, normalization and role checks. |
| `cookies.ts` | Cookie names (`nexusfit_*`; `__Host-` prefixed in production), `Secure`/`HttpOnly`/`SameSite` attributes and the shared `buildSessionCookie()` helper. |
| `accessToken.ts` | Rotating HMAC-signed QR access tokens (90 s TTL) for the entrance scanner. |
| `occupancyAccess.ts` | Who may see live/historical occupancy: premium members, or staff with the right permission. |
| `consent.ts` | Cookie-consent preferences persisted on the client. |
| `apiClient.ts` | Browser fetch wrapper that normalises the `{ success, error, message }` envelope. |
| `memberFetch.ts` | Member-only fetch wrapper: a `401` means the server session was revoked/expired, so it clears local state instead of showing a PIN error. |
| `format.ts` | Small shared formatting helpers. |
| `flags.ts` | Boolean-ish environment flags (`1`/`true`/`yes`) such as `DEMO_MODE`. |
| `maps.ts` | Directions URL builder (Google Maps on Android/desktop, Apple Maps on Apple mobile). |
| `scroll.ts` | In-page navigation that keeps the URL clean (no hash spam on section links). |
| `useEscapeKey.ts` | Escape-key dismissal hook used by modals. |
| `passwordHash.ts` | Async scrypt hash/verify with `timingSafeEqual` (sync variants only for seeding). |
| `rateLimit.ts` | In-memory fixed-window rate limiter + `getClientIp()`. |
| `auth.ts` | Client member session model (localStorage + cookie). |
| `storage.ts` | Client localStorage: saved plans and progressive-overload exercise logs. |
| `useGymConfig.ts` | Fetches `/api/config` once per session, falls back to `defaultGymConfig`. |
| `useNetworkStatus.ts` | Connection quality + manual Lite Mode toggle. |
| `useLocalAgentChat.ts` | Shared offline chat hook used by the chat modal and lite mode. |
| `useUTM.ts` | Captures UTM params into `sessionStorage`. |
| `testUtils/` | Test-only helpers — `browserStorage.ts` installs a `localStorage`/`window` shim so browser-storage code runs under the default Node test environment. |

---

## Branching

`main` is production. A commit there is what a deployment runs, so work does not
land on it directly:

```
main   ← production. Merged from dev only, and only after the gate is green.
 └ dev ← integration. Every change lands here first, with CI on it.
    └ <your branch> ← one feature or fix at a time.
```

The full gate is the same everywhere, and all of it must pass on `dev` before a
promotion:

```bash
npx tsc --noEmit --incremental false
npx vitest run                 # 919 tests / 69 files
npm run lint                   # 0 errors
npm run check:docs             # 0 errors
npm run build
npm run demo:build
npm audit --omit=dev
```

**Promoting:** open a pull request from a short-lived `release/*` branch to
`main`, merge it, and let the branch be deleted.

Do **not** open the pull request from `dev` itself. The repository has
*Delete branches on merge* enabled — which is right, it is what stops merged
Dependabot branches accumulating — but it deletes whatever branch the PR came
from, and `dev` is long-lived. Promoting from `dev` deletes it, and the next push
has to recreate it from `main`:

```bash
git checkout dev && git merge --ff-only origin/main
git checkout -b release/seo-2026-12 && git push -u origin release/seo-2026-12
gh pr create --base main --head release/seo-2026-12
```

(That is not hypothetical: it happened twice before this note was written.)

`main` is protected, so a direct `git merge` + `git push` is rejected — verified:
the push fails with *"Changes must be made through a pull request"*. The
protection also enforces, on admins as well as everyone else:

- a pull request is required (no direct pushes, no exceptions);
- six status checks must pass — the Postgres deployment verification, install/
  typecheck/lint/test, the production audit and SBOM, Gitleaks, CodeQL analysis,
  and dependency review;
- the branch must be **up to date** with `main`, so a PR cannot be merged against
  a stale base;
- force pushes and branch deletion are refused.

Squash or merge-commit both work; a merge commit is what preserves `dev`'s
individual changes beneath the promotion.

**Dependency updates** target `dev` through `.github/dependabot.yml`, because a
version bump is exactly the change that should clear the gate before production —
a lockfile edit can invalidate the native `sharp` build or the Postgres migrations.

**Two things this does not do**, stated so nobody assumes otherwise:

1. `main` is **not protected**. A direct push still bypasses the whole flow. Ask if
   you want that enforced — it is a repository setting, not a code change.
2. CI tells you something broke; it cannot tell you the app *feels* right. The
   floor-plan editor, the admin panel and the member portal have no automated
   browser coverage, so a manual pass before promoting is still worth the five
   minutes.

## Getting Started

**Requirements:** Node.js **26+**, npm, and a **Postgres** server you can reach.
`DATABASE_URL` is mandatory — the app has no embedded database to fall back to.
Migrations run as a privileged role, so locally you also need either
`MIGRATION_DATABASE_URL` or a `DATABASE_URL` that names the owner role.

```bash
# 1. Install dependencies
npm install

# 2. (Optional) configure the AI key, the admin password and DATABASE_URL
cp deploy/.env.production.example .env.local

# 3. Apply the schema (once per database, and before every deploy)
npm run db:migrate   # or: npm run db:migrate:status to see what is pending

# 4. Development server
npm run dev          # http://localhost:3000

# 5. Production build
npm run build && npm run start
#   or run the standalone server directly:
npm run serve:prod   # node .next/standalone/server.js
```

**Demo credentials.** These are the fixtures the tests and the browser demo use:

| Member code | PIN | Tier |
|---|---|---|
| `NX-8492` | `1234` | All-Access **+ AI Copilot** |
| `NX-3109` | `1234` | Standard (no AI access) |

> **They are not seeded into a deployed database in this release.** The SQLite
> build created them on first boot and the `DEMO_MODE` / `SEED_DEMO_MEMBERS`
> switches still exist in the seeding code, but nothing currently calls that
> seeding path at boot (see [Known Gaps](#known-gaps--roadmap)). The gates that
> *do* still apply are the important ones: `adminSeedPassword()` refuses to fall
> back to a known password in production, and `verifyPin` still verifies real
> hashes. On a real deployment you create members from **Admin → Μέλη**, or seed
> them into the test database with `seedDemoMember()`.
>
> The `NX-3109` access-anomaly fixtures and the 8 weeks of seeded historical
> visits were part of that same SQLite boot seeding and are likewise absent from
> a deployed Postgres instance.

The admin panel lives at `/admin` and accepts the legacy `ADMIN_PASSWORD` (owner/
recovery) or a named staff admin account created from **Admin → Προσωπικό**.
Admin login answers `503` when the tenant row itself does not exist — see
[Multi-tenancy](#multi-tenancy-many-gyms-one-deployment).

**npm scripts**

| Script | Purpose |
|---|---|
| `npm run dev` | Next.js dev server |
| `npm run build` | Production build (standalone output) |
| `npm start` | `next start` |
| `npm run serve:prod` | Run the self-contained standalone server |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | `vitest run` |
| `npm run format` | Prettier write |
| `npm run format:check` | Prettier check (no writes) |
| `npm run check:docs` | Verify the docs still match the code (see [Testing](#testing)) |
| `npm run db:migrate` | Apply pending Postgres migrations (needs a DDL-capable `DATABASE_URL`) |
| `npm run db:migrate:status` | List applied and pending migrations, change nothing |
| `npm run audit:prod` | `npm audit --omit=dev --audit-level=high` |
| `npm run sbom` | Generate a CycloneDX SBOM (`sbom.json`) |
| `npm run tenant:create -- <id> <name> <domain> <password> [trainerPassword]` | Provision a tenant (see [Multi-tenancy](#multi-tenancy-many-gyms-one-deployment)) |
| `npm run tenant:password -- <id> <admin\|trainer> <password>` | Set or rotate a tenant's admin/trainer password |
| `npm run demo:dev` | Vite dev server for the interactive demo (port 5174) |
| `npm run demo:build` | Static demo build into `site/dist` |
| `npm run demo:preview` | Serve the built demo locally |
| `npm run docker:build` | Build the application image |
| `npm run docker:up` | `docker compose up -d --build` (see [Deployment](#deployment)); brings up Postgres and runs the migrations first |
| `npm run docker:down` | `docker compose down` (the `nexusfit_pgdata` volume survives) |

---

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `GEMINI_API_KEY` | No | — | Google AI Studio key. When absent, the AI chat uses the local engine. |
| `GEMINI_MODEL` | No | `gemini-2.0-flash-lite` | Gemini model id used by `/api/ai-agent/chat`. Validated as a URL path segment; a malformed value falls back to the default instead of failing the request. |
| `ADMIN_PASSWORD` | For admin | — | Seeds the **default tenant's** admin password. In production a missing value does **not** fall back to a default: `adminSeedPassword()` returns `null`, the tenant is not seeded, and admin login returns `503`. Development falls back to `admin`. Additional tenants get their own password via `npm run tenant:create`. **Caveat: the seeding function that reads this (`seedDefaultTenant`) is currently called only from tests**, so on a fresh database this variable alone does not create the tenant — run `npm run tenant:create -- default ...` as well. |
| `SESSION_SECRET` | Production | — | HMAC key used to sign member session cookies. Member login returns `503` in production if unset or shorter than 16 characters. Generate with `openssl rand -hex 32`. |
| `MEMBER_SESSION_IDLE_SECONDS` | No | `604800` (7 days) | Idle timeout for a member session; minimum 60 seconds. A request after this window revokes the session. |
| `MEMBER_SESSION_ABSOLUTE_SECONDS` | No | `2592000` (30 days) | Absolute session lifetime from login; also used as the cookie `Max-Age`. |
| `MEMBER_SESSION_TOUCH_SECONDS` | No | `60` | Minimum interval between `last_seen_at` writes; avoids a database write on every polling request. |
| `MEMBER_SESSION_MAX_ACTIVE` | No | `10` | Maximum active sessions per member (1–100); the oldest sessions are revoked when a new login exceeds the cap. |
| `CRON_SECRET` | For retention | — | Shared secret required by `POST /api/cron/retention`. The route returns `503` if unset. |
| `DATABASE_URL` | **Yes** | — | Postgres DSN, e.g. `postgres://nexusfit_app:...@localhost:5432/nexusfit`. NexusFit stores everything in Postgres; there is no embedded-database fallback. The app must connect as a **non-superuser** role (`nexusfit_app`), because a superuser bypasses Row Level Security and every tenant would see every other tenant's rows. |
| `DATABASE_POOL_MAX` | No | `10` | Maximum pooled connections. Ten is deliberate for a single gym on a 4 GB VPS, where Postgres' default of 100 would be the largest memory consumer on the box. |
| `DEMO_MODE` | No | — | Switches the seeding helpers to known demo values (`admin1` / `trainer1` and the `NX-8492` / `NX-3109` members) even when `NODE_ENV=production`, and makes `instrumentation.ts` warn at boot that demo credentials are active. **Caveat: the boot-time seeding entry point is currently not called, so on a deployed instance this flag has no effect beyond that warning** — see [Known Gaps](#known-gaps--roadmap). **Never on a real deployment.** |
| `SEED_DEMO_MEMBERS` | No | — | Narrower alternative to `DEMO_MODE`: same demo-member seeding, members only. Subject to the same caveat — it is warn-only in the current build. Demo instances only. |
| `TRAINER_PASSWORD` | No | — | Optional legacy shared trainer password for the default tenant. Staff trainer accounts created in Admin → Προσωπικό do not depend on it. Unset in production disables only the legacy shared login; development/demo fall back to `trainer1`. Rotate with `npm run tenant:password -- default trainer '<new>'`. |
| `ACCESS_CONTROL_KEY` | For QR access | — | Shared secret (16+ chars) that the entrance scanner sends in `x-access-key` to `POST /api/access/scan`. Unset disables QR access. |
| `GYM_TIMEZONE` | No | `Europe/Athens` | Timezone used to group visits into weekday/hour buckets for the occupancy forecast. |
| `NEXT_PUBLIC_SITE_URL` | No | — | Canonical site URL used for SEO metadata (`metadataBase`). Build-time: rebuild to change. |
| `NEXT_PUBLIC_THEME_PREVIEW` | No | shown | Build-time flag. Set to `0` to hide the theme preview control and the `?theme=` override. Unset (e.g. a Vercel preview) shows them; the Docker build defaults to `0`. |
| `PORT` / `HOSTNAME` | No | `3000` / — | Standalone/Docker server binding (read by the Next.js server, not by app code). |
| `SITE_DOMAIN` | Docker only | `localhost` | Domain Caddy uses for TLS in `docker-compose.yml`. |
| `POSTGRES_DB` | Docker only | — | Database name for the `postgres:17-alpine` service, and the `PGDATABASE` the backup sidecar dumps. Read by `docker-compose.yml`, not by app code. |
| `POSTGRES_USER` | Docker only | — | The **owner/superuser** role: the `migrate` service, the provisioning CLIs and `pg_dump` connect as it. Never given to the app — a superuser bypasses Row Level Security. |
| `POSTGRES_PASSWORD` | Docker only | — | The owner role's password. `openssl rand -hex 24`. |
| `POSTGRES_APP_PASSWORD` | Docker only | — | The `nexusfit_app` password. Read **once**, on first initialisation of an empty volume, by `deploy/postgres/init-app-role.sh`. Changing it later does not rotate the role — use `ALTER ROLE`. |
| `MIGRATION_DATABASE_URL` | Docker only | — | The **privileged** DSN (`nexusfit_owner`), used only by the one-shot `migrate` service. Migrations cannot run as the app role, which has no DDL permission. |
| `BACKUP_DIR` | Docker only | `/backups` | Where the backup sidecar writes its `pg_dump -Fc` archives. Set in `docker-compose.yml`, bind-mounted from `deploy/backups/`. |
| `BACKUP_RETENTION_DAYS` | Docker only | `14` | Archives older than this many days are deleted by the backup sidecar. |
| `ALLOW_MIGRATE_AS_SUPERUSER` | Docker only | `1` in compose | Set by `docker-compose.yml` for the one-shot `migrate` service, whose DSN names `POSTGRES_USER` — a superuser, which is correct for migrations and fatal for the app. Without it `deploy/migrate.mjs` refuses a DSN whose role is `postgres`, so an accidental superuser default cannot slip through silently. |

> **Model selection:** `GEMINI_MODEL` overrides the default `gemini-2.0-flash-lite`
> (see the table above). The value is validated as a URL path segment, so a typo
> falls back to the default rather than breaking the copilot.

---

## Data Layer (Postgres)

The schema and every query live in `src/lib/db/postgres/`. There is no second
implementation and no embedded database.

**The `Repository` seam.** `src/lib/db/repository.ts` declares one async
interface — 76 methods — and `src/lib/db/index.ts` exposes
`getRepository(tenantId)`, which returns a repository bound to one gym and caches
it in a `Map`. Both implementations this project has had were written against
that same interface, which is why the migration from SQLite to Postgres touched
the storage layer and left the ~84 call sites outside it alone — callers still
import `getRepository`, and only the code behind it changed.

`postgres/repository.ts` assembles the whole interface from per-surface
factories: `membersPg`, `visitsPg`, `staffPg`, `auditPg`, `leadsPg` and
`contentPg` (which itself composes `configPg`, `floorPlanPg` and `mediaPg`).
Each factory returns a `Pick<Repository, …>` covering its own tables, so the
spread in `createPostgresRepository` only type-checks when every method is
implemented somewhere. Forgetting to port a method is a build error, not a
runtime `undefined is not a function`.

**Tenant scoping.** `postgres/client.ts` is the only place the tenant is set.
Every unit of work runs in one transaction that begins with:

```sql
SET LOCAL ROLE nexusfit_app;
SELECT set_config('app.tenant_id', $1, true);
```

`set_config(..., true)` is the bind-parameter equivalent of `SET LOCAL` — `SET`
is a utility statement and takes no parameters, so the value has to go through a
function. Both are transaction-scoped, which is the point: a pooled connection
cannot carry one gym's identity into the next request. The tenant id arrives from
a `Host` header lookup, so binding it rather than interpolating it removes a
tenant-boundary injection rather than merely escaping it.

The tenant is bound once, in `createTenantDb`, and every factory receives that
same bound helper. No individual method sets it, so no method can forget to — and
that is what makes the row-level policy trustworthy rather than hopeful.

### Schema and migrations

The schema is six ordered SQL files in
`src/lib/db/postgres/migrations/`:

| File | What it does |
|---|---|
| `001_initial.sql` | Every table, plus indexes. Translated from the SQLite DDL: `TEXT` ISO-8601 becomes `TIMESTAMPTZ`, JSON-in-`TEXT` becomes `JSONB`, `BLOB` becomes `BYTEA`, INTEGER-as-boolean becomes `BOOLEAN`, and every table gains `tenant_id`. |
| `002_rls.sql` | Enables **and forces** Row Level Security on every tenant table, and creates the `tenant_isolation` policy. |
| `003_roles.sql` | Creates `nexusfit_app` (`NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`) and grants DML only. Re-asserts the attributes on every run, so a role that gained `SUPERUSER` by accident is caught rather than trusted. |
| `004_floor_plan.sql` | The `floor_plan` table (a `BYTEA` payload, its own table so it never inflates the config blob every visitor downloads), its policy, and an explicit `GRANT`. |
| `005_visits_one_open_per_member.sql` | Closes pre-existing duplicate open visits, then adds the partial unique index that makes "one open visit per member" an invariant instead of a race. |
| `006_media_alt_size.sql` | Adds `media.alt` and `media.size` and backfills `size` from `octet_length(data)`. |

`schema_migrations` (`version`, `name`, `applied_at`) records what has run. The
runner inserts the bookkeeping row in the *same transaction* as the DDL, so a
failure leaves neither the change nor the record behind, and a retry after a
crash re-runs exactly the version that did not commit.

### Two roles, and why the split is a security requirement

| Role | Attributes | Used by |
|---|---|---|
| `nexusfit_app` | `NOSUPERUSER`, DML only (`SELECT`/`INSERT`/`UPDATE`/`DELETE`), no DDL, no `TRUNCATE`, `SELECT`-only on `tenants` | The long-running application, and nothing else |
| the migration/owner role | Superuser or table owner; DDL, `pg_dump` | `npm run db:migrate`, the provisioning CLIs, backups |

Both halves are load-bearing, and either one alone silently does nothing:

- `FORCE ROW LEVEL SECURITY` closes the **table owner** exemption. Without
  `FORCE`, the owner reads every row.
- Connecting as a **non-superuser** closes the **superuser** exemption. A
  superuser bypasses every policy unconditionally, with no error to notice.

The side effect of the app role having no DDL is deliberate: the application
cannot alter its own schema even by accident, so migrations are a separate
single-writer step.

### Row Level Security

Isolation is a row-level policy, not a convention. Every tenant table carries
`tenant_id`, and every policy is the same shape:

```sql
USING      (tenant_id = current_setting('app.tenant_id', true))
WITH CHECK (tenant_id = current_setting('app.tenant_id', true))
```

The `true` second argument means "return NULL if unset" instead of raising, and a
NULL comparison yields NULL — so a transaction that forgot to set the tenant sees
**no rows**, not all of them. It fails closed.

`USING` covers reads and `WITH CHECK` covers writes, so a tenant cannot insert a
row belonging to another gym, and cannot address one by primary key. The
adversarial proof is `src/lib/db/postgres/rls.test.ts`, which runs against a real
Postgres (PGlite, in WASM) as `nexusfit_app`: it asserts a tenant sees only its
own members, cannot read another tenant's row even by id, cannot write one, sees
nothing when no tenant is set, cannot escape by naming another tenant in a
`WHERE` clause, stays inside its boundary across many sequential tenants, and is
denied DDL. It also asserts `relforcerowsecurity` on every tenant table, because
on the first version of that suite `ENABLE` alone left the table owner exempt and
the test passed while leaking.

`tenants` and `schema_migrations` are deliberately outside the policy: the
registry has to be readable *before* a tenant is known.

### Running migrations

```bash
npm run db:migrate          # apply every pending migration
npm run db:migrate:status   # list applied and pending, change nothing
```

Both read `DATABASE_URL` and run as whatever role it names, so the migrations
need a DSN with DDL rights. Migrations are **not** a boot hook: applying DDL while
the app starts only works if exactly one process boots at a time, which is false
under PM2 cluster mode and under Kubernetes. In the Docker stack
(`deploy/docker-compose.yml`) a one-shot `migrate` service runs them, and the app
waits for it to exit 0.

Each file also opens and closes its own transaction so it can be run by hand with
`psql -f`; the runner strips that outer pair, because a nested `BEGIN` would let
the inner `COMMIT` end the runner's transaction early and split the DDL from the
record that says it ran.

**Schema**

Every table below except `tenants` and `schema_migrations` carries `tenant_id`
and is under the `tenant_isolation` policy.

| Table | Key columns | Notes |
|---|---|---|
| `tenants` | `id` (PK), `name`, `domains` (JSONB, GIN-indexed), `admin_password_hash`, `trainer_password_hash`, `access_key_hash`, `created_at` | The registry: which gym owns which `Host`. Read by the app; written only by the provisioning CLIs. |
| `schema_migrations` | `version` (PK), `name`, `applied_at` | One row per applied migration, written in the same transaction as its DDL. |
| `members` | `id`, `member_code`, `email`, `pin_code`, `tier_name`, `has_ai_access` (BOOLEAN), `subscription_status`, `expires_at` (DATE), `created_at` (TIMESTAMPTZ) | `pin_code` stores an `scrypt:…` hash. `UNIQUE (tenant_id, member_code)` and `UNIQUE (tenant_id, email)` — per gym, not globally, because two gyms may both have an `NX-1000`. |
| `member_avatars` | `member_id` (PK, FK → `members` ON DELETE CASCADE), `tenant_id`, `data` (BYTEA), `mime_type`, `width`, `height`, `size_bytes`, `updated_at` | Profile pictures, resized server-side to ≤512 px and re-encoded as JPEG with EXIF stripped (~37 KB each). One row per member, replaced on re-upload. Kept out of `media` so a person's face is not published with the venue gallery, and out of `members` so the roster query never drags blobs. The FK cascade means erasing a member removes their photo. |
| `workout_plans` | `id`, `member_id` (FK → members, `ON DELETE CASCADE`), `plan_json` (JSONB), `created_at` | `plan_json` is the full `GeneratedWorkoutPlan`, stored as a JSON value rather than a string. No size cap is enforced on this path today — the route validates only that a `plan` is present. |
| `exercise_logs` | `id`, `member_id` (FK → members, `ON DELETE CASCADE`), `exercise_name`, `weight_kg` (NUMERIC), `reps`, `logged_at` | Server-synced progressive-overload weight logs; ordered newest first and deleted with the member. |
| `member_sessions` | `session_id_hash` (PK), `member_id` (FK → members, `ON DELETE CASCADE`), `created_at`, `last_seen_at`, `expires_at`, `revoked_at`, `ip`, `user_agent` | Server-side member sessions. Only the SHA-256 hash of the session id is stored; expiry and revocation are enforced on every member API. Expired/revoked rows are purged by the retention cron. |
| `visits` | `id`, `member_id` (FK → members, `ON DELETE CASCADE`), `check_in_at`, `check_out_at`, `last_activity_at` | One row per visit; open visits (`check_out_at IS NULL`) feed the occupancy count. A **partial unique index** on `(tenant_id, member_id) WHERE check_out_at IS NULL` makes the one-open-visit rule an invariant, so two concurrent check-ins cannot both succeed. Idle/stale visits close at `min(now, base + window)`. |
| `access_events` | `id` (BIGINT identity), `member_id` (FK → members, `ON DELETE CASCADE`), `event_type`, `details` (JSONB), `created_at` | Duplicate-entry and quick-re-entry anomalies for the weekly alarm. Retained 12 months and purged by the retention cron. |
| `staff_accounts` | `id`, `name`, `email`, `role` (`admin`/`trainer`), `password_hash`, `permissions` (JSONB), `active` (BOOLEAN), `created_at`, `updated_at`, `last_login_at` | Named staff accounts per tenant, `UNIQUE (tenant_id, email)`. Deactivating the account or rotating its password revokes its sessions immediately; password hashes never leave the server. |
| `staff_sessions` | `id` (PK), `actor_key`, `role`, `created_at`, `expires_at`, `revoked_at` | Server-side sessions for legacy admin/trainer logins and named staff accounts (`id` stores the SHA-256 of the cookie session id). Checked on every admin/trainer request for revocation and expiry. |
| `audit_log` | `id` (BIGINT identity), `actor_id`, `actor_name`, `actor_email`, `actor_role`, `actor_legacy` (BOOLEAN), `action`, `entity_type`, `entity_id`, `details` (JSONB), `ip`, `created_at` | Append-only staff/admin action history. Retained 12 months and purged by the retention cron; actor identifiers are anonymized when a staff account is deleted. Paged on `created_at DESC, id DESC`, because a timestamp alone does not order two rows written in the same millisecond. |
| `member_notifications` | `id`, `member_id` (FK → members, `ON DELETE CASCADE`), `type`, `title`, `body`, `dedupe_key`, `read_at`, `created_at` | In-app notification feed. `UNIQUE (member_id, dedupe_key)` makes generation idempotent via `ON CONFLICT DO NOTHING`; deleted with the member. |
| `lead_inquiries` | `id`, `full_name`, `email`, `phone`, `goal`, `preferred_plan`, `notes`, `status`, `created_at` | `status`: `pending` / `contacted` / `registered`. |
| `site_config` | `(tenant_id, key)` (PK), `value` (JSONB), `updated_at` | The white-label config, stored under key `gym_config`. Deliberately does **not** hold the floor plan: see `floor_plan`. |
| `floor_plan` | `(tenant_id, id)` (PK, `id` always `default`), `payload` (BYTEA), `payload_format`, `updated_at` | The gym floor plan, in its own table so it is never part of the `gym_config` blob every visitor downloads. `payload` is **gzipped** behind a 3-byte `NF` + format-tag envelope (`payload_format` = `gzip`); `src/lib/db/postgres/floorPlanPg.ts` owns the container and the 8 MB inflate cap, and the data layer treats the contents as opaque bytes — the plan's format belongs to `src/modules/gym-floor-plan` and the codec seam at `src/app/api/floor-plan/codec.ts` (see [`docs/features/gym-floor-plan.md`](docs/features/gym-floor-plan.md)). A corrupt or hostile blob degrades to "no plan", never to a crash. |
| `media` | `id`, `filename`, `mime_type`, `size`, `alt`, `data` (BYTEA), `published`, `created_at` | Gallery photos, stored in the database rather than on disk, so a `pg_dump` backup and the row policy both cover them. |

**Guarantees**
- **PIN hashing** — `passwordHash.ts` uses async `scrypt` with a per-hash salt and compares
  with `timingSafeEqual`. The sync variants exist only for seeding and CLIs.
  `verifyPin` still accepts a stored value that is not a `scrypt:` hash by
  comparing it directly, which keeps a hand-written or pre-hash row working.
- **PINs never leave the server** — the admin projection
  (`ADMIN_COLUMNS` in `membersPg.ts`) is an explicit column list that omits
  `pin_code`; the admin API can never return it.
- **Input validation** at the boundary — email regex, PIN format `^\d{4,8}$`, name
  length 2–80, lead notes truncated to 2000 chars.
- **Graceful degradation** — `getGymConfig()` falls back to `defaultGymConfig`
  if the row is missing, unparseable or the query fails, so the site always renders.

### Migrating from SQLite

**SQLite support was removed in this release.** There is no fallback: if
`DATABASE_URL` is unset the app throws at pool construction rather than starting
on a local file.

An existing SQLite deployment must move its data across by hand:

1. **Export** from the old database. `sqlite3 data/nexusfit.db .dump`-style
   exports and the tenant registry at `data/registry.db` are the starting point.
2. **Create the schema**: `npm run db:migrate` against the new Postgres database,
   as a role with DDL rights.
3. **Provision the tenants** with `npm run tenant:create` (the `tenants` rows),
   then **import** the per-tenant rows, setting `tenant_id` on every one.
4. **Re-hash nothing, but check the shape:** `pin_code` hashes carry over
   unchanged, because the `scrypt:` format is the same. Timestamps must be
   converted from ISO-8601 text to real `TIMESTAMPTZ` values, and any
   JSON-in-`TEXT` column becomes `JSONB`.

**No automated export tool ships yet.** There is no migration script, no
`--from-sqlite` flag, and no compatibility shim in this repository; `scripts/`
contains the Postgres migration runner, the two tenant CLIs and two checkers.
Treat the steps above as a manual runbook, and rehearse it against a copy before
cutting over — the row-level policy means a row imported without the right
`tenant_id` is invisible rather than merely misplaced.

---

## API Reference

All endpoints return a `{ success: boolean, ... }` JSON envelope. Admin endpoints are
wrapped by `adminRoute()`, which accepts the legacy admin cookie or a named staff
admin's staff cookie (`nexusfit_admin` / `nexusfit_staff`; `__Host-` prefixed in
production). Trainer endpoints use `trainerRoute()`,
which accepts a staff trainer or the legacy trainer cookie and enforces the required
permission. Both return `401 { success: false, error: "Unauthorized" }` when the
session is missing/invalid, `403` for a missing permission, and `500` with a
standard error message if the handler throws.

### Public

| Method | Path | Body / Notes | Responses |
|---|---|---|---|
| `GET` | `/api/health` | Uptime probe (`force-dynamic`). | `200 { success, ok, uptime, timestamp }` |
| `GET` | `/api/config` | Admin-editable gym config for the public site. The floor plan is **not** included (it has its own endpoint). | `200 { success, config }` |
| `GET` | `/api/floor-plan` | Public gym floor plan, in its own table so it never bloats `/api/config`. The stored value is a gzipped payload, decompressed by the repository and decoded through the codec seam; an unreadable/invalid one yields `plan: null` + `invalid: true` instead of raw data. Cacheable: `Cache-Control: public, max-age=60, stale-while-revalidate=300` and a weak `ETag` derived from `updatedAt` (`304` on `If-None-Match`). | `200 { success, plan, updatedAt }` / `200 { success, plan: null, updatedAt: null }` (none saved) / `200 { success, plan: null, invalid: true, updatedAt }` (stored value invalid) / `304` / `500` |
| `POST` | `/api/leads` | `{ fullName, email, phone?, goal?, preferredPlan?, notes? }`. | `200 { success }`, `400` invalid fields |
| `POST` | `/api/auth/member` | `{ identifier, pin }` (member code **or** email + PIN). Creates a server-side session and sets the **HMAC-signed** member cookie (`nexusfit_member_id`; `__Host-` prefixed in production; HttpOnly, `Secure` in prod, `SameSite=Lax`; cookie up to 30 days, server idle timeout 7 days by default). | `200 { success, member }`, `400`, `401`, `503` (no `SESSION_SECRET`), `500` |
| `POST` | `/api/auth/logout` | Revokes the current server-side session and clears the cookie. `{ "all": true }` revokes every session for the member. | `200 { success, all }` |
| `GET` | `/api/member/me` | Returns the signed-in member's live profile, subscription status and saved plans (`Cache-Control: no-store`). | `200 { success, member }`, `401`, `404` |
| `GET` | `/api/member/avatar` | The signed-in member's own profile picture, as JPEG with `Cache-Control: private` and an ETag. Takes **no member id** — it always serves the session's member, so there is no reference to tamper with. | `200 image/jpeg`, `304`, `401`, `404` |
| `GET` | `/api/member/sessions` | Lists the member's active sessions (hashed id, created/last-seen/expiry, IP, user agent, `current`). | `200 { success, sessions }`, `401` |
| `DELETE` | `/api/member/sessions?id=<hashed-id>` | Revokes one of the member's sessions; revoking the current one also clears the cookie. | `200 { success, revokedCurrent }`, `400`, `401`, `404` |
| `POST` | `/api/member/workouts` | `{ plan }`. Requires the member session cookie (`nexusfit_member_id`, or its `__Host-` production name); the member is taken from that session, so a caller cannot write another member's plan. No size cap is enforced beyond the platform's request-body limit. | `200 { success }`, `400` missing or unsaveable plan, `401` not authenticated |
| `GET` | `/api/member/logs` | Lists the signed-in member's recent exercise weight logs (`Cache-Control: no-store`). | `200 { success, logs }`, `401` |
| `POST` | `/api/member/logs` | `{ exerciseName, weightKg, reps, loggedAt? }`. Saves a server-synced weight entry. | `201 { success, log }`, `400`, `401` |
| `GET` | `/api/member/export` | GDPR access/portability: downloads the signed-in member's data, plans, exercise logs, visits, notifications, access events and session history as JSON (`Content-Disposition: attachment`). Requires the member cookie. | `200` file, `401`, `404` |
| `GET` | `/api/member/notifications` | In-app notification feed; generates missing expiry/announcement/schedule entries idempotently. | `200 { success, notifications, unreadCount }`, `401`, `404` |
| `POST` | `/api/member/notifications` | `{ markAll: true }` or `{ id }` to mark read. | `200 { success, unreadCount }`, `400`, `401` |
| `GET` | `/api/member/access-token` | Rotating signed QR token (90 s) for the entrance scanner. Requires an active subscription and configured access control. | `200 { success, token, expiresAt }`, `401`, `403`, `503` |
| `DELETE` | `/api/member/erase` | GDPR erasure: deletes the signed-in member, their plans/logs (cascade) and any lead inquiries sharing their email, then clears the cookie. | `200 { success }`, `401` |
| `POST` | `/api/cron/retention` | Deletes lead inquiries older than 12 months, closes idle/stale visits, purges audit entries/access events older than 12 months and expired/revoked member and staff sessions. Requires the `x-cron-secret` header. | `200 { success, removed, visitsClosed, idleVisitsClosed, auditPurged, accessEventsPurged, memberSessionsPurged, staffSessionsPurged, tenants }`, `401`, `503` (no `CRON_SECRET`) |
| `POST` | `/api/ai-agent/chat` | `{ query, history? }`. Requires a signed-in member with an active AI subscription; rate-limited per IP and per member. Uses Gemini with `x-goog-api-key` header and falls back to the local engine on outage. | `200 { id, sender, text, timestamp, … }`, `400`, `401`, `403`, `429` (with `Retry-After`), `500` |
| `GET` | `/api/media` | Published gallery metadata. | `200 { success, media }` |
| `GET` | `/api/media/{id}` | Image bytes (`Cache-Control: immutable`, `nosniff`). | `200` image, `404` |
| `GET` | `/api/occupancy` | Premium-member-only live count. Standard members, non-members and expired subscriptions get `{ locked: true }` without numbers; admin/trainer cookies are allowed. | `200 { success, locked, inside?, capacity?, updatedAt }` |
| `GET` | `/api/occupancy/analytics` | `?weeks=8` (1–26). Premium-only average presence per weekday/hour from visits; same staff access as live occupancy. | `200 { success, locked, weeks, days, capacity, timezone }` |
| `POST` | `/api/checkin` | Entrance kiosk: `{ identifier, pin, action: "in" \| "out" }`. Rate-limited; no session is created. Any active subscription may check in/out; occupancy is returned only for Premium. | `200 { success, memberName, status, locked, occupancy }`, `400`, `401`, `403`, `404`, `429` |
| `GET` | `/api/member/visit` | Signed-in member's visit status; aggregate occupancy only with Premium. | `200`, `401`, `404` |
| `POST` | `/api/member/visit` | `{ action: "in" \| "out" \| "heartbeat" }`. Check-in requires an active subscription; checkout/heartbeat are always allowed; aggregate occupancy is Premium-only. | `200`, `400`, `401`, `403`, `404` |
| `POST` | `/api/access/scan` | Entrance turnstile/scanner only (not browsers): `{ token, direction: "in" \| "out" }` with `x-access-key: $ACCESS_CONTROL_KEY`. See [Access control](#access-control-device-authenticated). | `200 { success, allowed, direction, memberName, memberCode, status, occupancy }`, `400`, `401`, `403`, `404`, `409` (not inside), `429`, `503` (not configured) |

### Access control (device-authenticated)

`POST /api/access/scan` is for the entrance turnstile/scanner, not browsers. It
requires `x-access-key: $ACCESS_CONTROL_KEY` and a signed rotating token from
`GET /api/member/access-token`.

```bash
curl -X POST https://<domain>/api/access/scan \
  -H "content-type: application/json" \
  -H "x-access-key: $ACCESS_CONTROL_KEY" \
  -d '{"token":"<qr-token>","direction":"in"}'
```

- `in`: denies while already inside, when the subscription is inactive, or
  during the configured re-entry cooldown.
- `out`: denies when the member is not inside.
- Denials are written to the audit log (`access.denied`) with reason and IP.

### Admin (require the legacy admin or named staff-admin session)

| Method | Path | Body | Purpose |
|---|---|---|---|
| `POST` | `/api/admin/auth` | `{ email?, password }` | With `email`, logs in a named staff admin and sets the signed staff cookie. Without `email`, uses the legacy `ADMIN_PASSWORD` and legacy admin cookie (8 h; plain names in dev, `__Host-` prefixed and `Secure` in production). `503` if sessions are unconfigured, `401` if wrong. |
| `POST` | `/api/admin/logout` | — | Clears both the legacy admin and staff session cookies. |
| `GET` | `/api/admin/me` | — | Verifies the HttpOnly session (also logs out deleted/deactivated staff accounts). |
| `GET` | `/api/admin/staff` | — | List staff accounts (never password hashes). |
| `POST` | `/api/admin/staff` | `{ name, email, role, password, permissions? }` | Create an admin or trainer account. Passwords are scrypt-hashed. |
| `PATCH` | `/api/admin/staff` | `{ id, permissions?, active?, password?, … }` | Update permissions, active state or reset a password. Self-demotion/deactivation is blocked. |
| `DELETE` | `/api/admin/staff` | `?id=` | Permanently delete a staff account (GDPR), invalidate its sessions and anonymize its audit history. Self-deletion is blocked. |
| `GET` | `/api/admin/audit` | `?limit=&offset=&action=&entityType=&actorId=&from=&to=` | Paginated, filterable audit history (max 200 rows/page). Admin-only. |
| `GET` | `/api/admin/config` | — | Read the saved gym config. |
| `POST` | `/api/admin/config` | `{ config }` | Merge-and-save gym config. `400` if body missing. |
| `GET` | `/api/admin/floor-plan` | — | Read the floor plan for the editor, already parsed and validated. `{ success, plan, warnings, updatedAt }`; `plan: null` when none is saved, `invalid: true` when the stored value cannot be loaded. |
| `POST` | `/api/admin/floor-plan` | `{ plan }` | `200 { success, warnings }`; `400 { success: false, error: "Invalid floor plan", issues }` (the module's machine-readable issues), `400` for a missing/invalid body, `401`, `500`. Encodes through the codec seam and stores the resulting bytes (gzipped by the repository); the audit entry records the payload byte count and codec name. |
| `DELETE` | `/api/admin/floor-plan` | — | `200 { success, removed }`; `401`, `500`. |
| `GET` | `/api/admin/leads` | — | List all leads. |
| `DELETE` | `/api/admin/leads` | `?id=` | Delete a lead inquiry (GDPR erasure). |
| `POST` | `/api/admin/leads` | `{ … }` | Update a lead's status. |
| `GET` | `/api/admin/members` | `?id=` (optional) | List members (**never** includes `pin_code`), or fetch one member's profile, plans, visits and `exerciseLogs`. |
| `POST` | `/api/admin/members` | member fields | Create or update a member (upsert on `member_code`). Returns `400` / `409` on validation or email conflict. |
| `PATCH` | `/api/admin/members` | `{ id, updates }` | Edit profile fields, extend/toggle subscription or AI access, or rotate PIN (revokes member sessions). `400` / `404` / `409`. |
| `DELETE` | `/api/admin/members` | `?id=` | Permanent GDPR erasure: member, plans, visits and lead inquiries with the same email. |
| `GET` | `/api/admin/media` | — | List gallery photos with URLs and sizes. |
| `POST` | `/api/admin/media` | multipart `file`, `alt` | Upload a photo. The MIME type is detected from the bytes; max 4 MB, JPG/PNG/WebP/AVIF. |
| `DELETE` | `/api/admin/media` | `?id=` | Delete a photo. |
| `GET` | `/api/admin/occupancy` | — | Live count, who is inside, recent visits. |
| `POST` | `/api/admin/occupancy` | `{ memberId, action }` | Check a member in or out at the desk. |
| `GET` | `/api/admin/access` | — | Access anomaly alarms (>1 event / 7 days) and recent events. |

### Trainer (require a staff-trainer or legacy trainer session)

| Method | Path | Body | Purpose |
|---|---|---|---|
| `POST` | `/api/trainer/auth` | `{ email?, password }` | With `email`, logs in a staff trainer account and sets the staff cookie. Without `email`, uses the legacy `TRAINER_PASSWORD` and legacy trainer cookie. Rate-limited per IP and email. |
| `POST` | `/api/trainer/logout` | — | Clears both trainer and staff cookies. |
| `GET` | `/api/trainer/me` | — | Session + role + permissions (legacy shared login included). |
| `GET` | `/api/trainer/members` | `?id=` optional | Requires `members_view`. Member list, or one member with plans and visits. |
| `GET` | `/api/trainer/occupancy` | — | Requires `occupancy_view`. Live count, who is inside, recent visits. |
| `POST` | `/api/trainer/occupancy` | `{ memberId, action }` | Requires `occupancy_manage`. Check a member in or out. |
| `GET` | `/api/trainer/config` | — | Requires `announcements_manage` or `schedule_manage`. |
| `POST` | `/api/trainer/config` | `{ announcements?, schedule? }` | Saves only the slice(s) the trainer is allowed to edit. |

---

## The AI Subsystem

The AI chat endpoint (`src/app/api/ai-agent/chat/route.ts`) runs a strict, cost-aware
pipeline:

1. **Rate limit** — in-memory per-IP bucket; over-limit requests get `429` + `Retry-After`.
2. **Safety harness pre-flight** (`aiSafetyHarness.ts`, **zero token cost**):
   - **Persona lock / out-of-scope blocker** — rejects coding, homework and jailbreak
     attempts with a canned in-scope refusal.
   - **Medical & steroid red-flag filter** — returns a safety warning and advises
     consulting a doctor/physiotherapist instead of calling the model.
   - Flags whether the query needs **web search** (scientific/supplement topics) and
     matches relevant local exercises.
3. **Gemini call** — if `GEMINI_API_KEY` is set, a single request to the model named
   by `GEMINI_MODEL` (default `gemini-2.0-flash-lite`) with the safety system prompt,
   optionally with **Google Search grounding** enabled.
4. **Local deterministic fallback** — if there is no key, the call fails, or it returns
   nothing usable, `aiAgentChat.ts` answers locally (injury substitutions, alternatives,
   nutrition, sets/reps). This is what powers the fully offline Lite Mode.

**Plan generation is separate and always local** — `aiWorkoutEngine.ts` is pure,
deterministic TypeScript with no network dependency. It picks a split from
`daysPerWeek` (3 → full body, 4 → upper/lower, 5+ → push/pull/legs), adjusts sets, reps,
RPE and rest by goal (strength / hypertrophy / fat loss / endurance), excludes exercises
whose `injuryRisks` intersect the user's injuries, and builds warm-up and cardio
recommendations. This is why plans work instantly and offline.

---

## White-label Configuration

`src/config/gymConfig.ts` exports `defaultGymConfig` — the single object describing the
gym: name, legal name, tagline, address, working hours, socials, stats, facilities,
class schedule, trainers and pricing plans. Its shape is the `GymConfig` type in
`src/types/index.ts`.

- The public site reads it through `useGymConfig()`, which fetches `/api/config`
  **once per page session** (a module-level shared promise) and renders the static
  default until the server copy arrives.
- Admins edit slices of it in the admin **Pricing / Schedule / Info** tabs; the merged
  object is persisted to the `site_config` table and served by `/api/config`.
- The **floor plan is not part of this object**. It lives in the `floor_plan` table and
  is served by `/api/floor-plan`, so the plan never inflates the config payload every
  visitor downloads and an unrelated admin save never rewrites it. Its format belongs to
  the portable [`src/modules/gym-floor-plan`](src/modules/gym-floor-plan/README.md)
  module; the data layer stores the plan as **opaque bytes**, gzipped into a `BYTEA`
  column (`src/lib/db/postgres/floorPlanPg.ts`), and the routes are the only place
  those bytes meet the plan object — through the single codec seam in
  [`src/app/api/floor-plan/codec.ts`](src/app/api/floor-plan/codec.ts).

To re-brand for another gym you change the seeded config (via admin, or by editing
`defaultGymConfig` for a fresh install) — no component changes required.

---

## Multi-tenancy (many gyms, one deployment)

One Next.js process can serve many independent gyms. Each gym is a **tenant** with
its own admin credentials, its own gym config and its own rows; the process
resolves the tenant from the request's `Host` header. All gyms share one Postgres
database, and a row-level policy keeps their rows apart.

**How a request is routed**

1. The host is normalised (`port` stripped, lower-cased) and looked up in the
   tenant registry, which is cached in memory for 10 seconds.
2. The matching tenant id is passed to `getRepository(tenantId)`, which returns a
   repository bound to that tenant: every call runs in a transaction that sets
   `app.tenant_id` first, so the row-level policy limits it to one gym's rows.
3. **Unmatched hosts fall back to the `default` tenant**, so `localhost`, an IP
   address or your existing single-gym domain keep working with no configuration.

> Tenant resolution happens in the Node runtime (route handlers), **not** in the
> Next proxy. The proxy only performs the cheap same-origin/CSRF check; keeping
> tenant lookup and database access in route handlers avoids coupling the global
> request path to the data layer.

**The tenant registry** is the `tenants` table (`id`, `name`, `domains` (JSONB,
GIN-indexed), `admin_password_hash`, `trainer_password_hash`, `access_key_hash`,
`created_at`). It sits outside the row policy on purpose: the lookup happens
before any tenant is known, so it cannot run inside a tenant-scoped transaction.
`003_roles.sql` therefore grants the app role `SELECT` on it and nothing more;
writes go through the provisioning CLIs. If a transient error occurs while
refreshing the domain cache, the previous valid mapping is preserved rather than
collapsing custom domains to `default`.

**Why tenant resolution stayed synchronous.** `resolveTenantIdFromHeaders` is
called on every request. Postgres is async, and making the resolver async would
have meant threading a promise through every call site for no behavioural gain.
Instead it answers from a `Map` rebuilt at most once per 10-second TTL; on a miss
it serves the cached (possibly stale) map and refreshes in the background,
single-flighted so concurrent requests cannot stampede the database. A cold cache
falls back to `DEFAULT_TENANT_ID`, which is what an unknown host resolves to
anyway. `getTenant`, `listTenants` and `createTenant` *are* async — they serve the
admin console and the CLIs, where a promise is free.

**Provisioning a gym.** A tenant is a row in `tenants`; nothing else has to be
created, because every table already exists and the config falls back to
`defaultGymConfig` until an admin saves one.

```bash
# id, display name, domain(s), admin password, optional trainer password
npm run tenant:create -- iron "Iron Gym" iron.example.com 'S3cret!' 'TrainerS3cret!'

# Set or rotate either password later
npm run tenant:password -- iron trainer 'NewTrainerS3cret!'
```

Both scripts take `DATABASE_URL` and write with whatever role it names. That has
to be the owner/migration role here: `nexusfit_app` may only `SELECT` from
`tenants`, so provisioning as the app role fails with `permission denied`. New
tenants are live on the next request — the registry is re-read per 10-second
cache window, so no restart is needed. Removing a gym means deleting its `tenants`
row, which cascades to every tenant table.

> **Check this before you deploy a fresh database.** `seedDefaultTenant()` (the
> `ADMIN_PASSWORD` → default tenant path) is exported by `src/lib/tenants.ts` but
> is currently called only from tests: nothing invokes it at boot. On a database
> where no tenant row was created, every host resolves to `default`, `getTenant`
> returns `null`, and admin login answers `503` — by design, because the
> credential does not exist. Run `npm run tenant:create -- default ...` once
> against a new database, and treat the seeding gap as a known defect rather than
> an operator mistake.

**Multiple admins:** each tenant has its own staff table and its own data. Named
admin and trainer accounts are stored per tenant, their sessions are bound to
`tenantId + account + password hash`, and the legacy admin token is derived from
`tenantId + adminPasswordHash`. A cookie issued on gym A is rejected on gym B.
This supports many gyms and many named admins/trainers per gym in one deployment.
The legacy `ADMIN_PASSWORD` remains an owner/recovery credential and is not shown
in the staff list.

**A chain of gyms (2–3 locations, same brand):** create one tenant per domain
(`thessaloniki.example`, `athens.example`, …) with the same `gymName`, but its own
address, coordinates, staff, members and occupancy. This works today and keeps
each location's data isolated. A **shared member/chain identity** (one member can
enter all locations with the same QR) is a separate feature: it needs a tenant
group/shared member registry, because QR tokens and member sessions are
tenant-bound by design. Decide first whether the locations are independent
franchises or one chain with cross-location access.

**Data layout.** There is no data directory any more. One Postgres database holds
every gym:

```
nexusfit (one Postgres database)
├── tenants              # which gym owns which Host — outside the row policy
├── members              # every tenant's rows, filtered by app.tenant_id
├── visits
├── workout_plans
├── staff_accounts
├── audit_log
├── site_config
├── floor_plan
└── …                    # every other table carries tenant_id
```

**Adding a gym is a three-step operation:** create the tenant, point its DNS at
this host, and add its domain to the reverse proxy's TLS configuration. Gyms on
**different apex domains each need their own certificate** (Caddy issues them
automatically for domains listed in its site block); gyms on subdomains of one
domain can share a wildcard certificate.

**Operational notes**

- Backups are a `pg_dump -Fc` of the whole database, so they cover every tenant at
  once. `deploy/backup-db.sh` (cron) and the compose `db_backup` sidecar produce
  the same artefact. Both must run as the privileged owner role: `pg_dump` sets
  `row_security = off`, and the app role is subject to the policy, so a dump taken
  as `nexusfit_app` either errors out or writes an incomplete archive. Both
  scripts refuse that role rather than guess.
- Lead retention (`/api/cron/retention`) iterates **every** tenant returned by
  `listTenants()`; a gym with no rows is a no-op, not an error.
- Rate limits are keyed by `tenantId + IP`, so one gym cannot consume another
  gym's allowance. They are still held in process memory, so the limit is per
  process — see [Known Gaps](#known-gaps--roadmap).

**Known limitations:** the audit log is append-only per tenant, but it has no
external SIEM export — it is read through `/api/admin/audit` and nothing pushes
it anywhere. IP addresses come from the request headers, so configure trusted
proxy headers before relying on them for forensics. Tenants are now rows rather
than files, so cross-gym reporting is a `SELECT` away — but no report exists yet,
and every query that ignores `app.tenant_id` reads nothing rather than everything.

**What is *not* covered by the row policy:** `tenants` itself. It has to be
readable before a tenant is known, so one gym's registry row (its id, display
name and domains) is visible to the code path that resolves a host. No member,
plan, visit or config row is.

---

## Offline / Lite Mode

`useNetworkStatus()` combines the Network Information API, the `Save-Data` header and a
manual toggle. When the connection is 2G / slow-3G / offline (or the user opts in),
`app/page.tsx` swaps the dashboard for `GymFloorLiteMode`: a barebones gym-floor view
with an offline AI coach and an exercise checklist that makes **zero network requests**.

---

## Security

- **No SQL injection surface** — every query is a prepared statement with bound
  parameters. The one value that cannot be a parameter (`SET LOCAL ROLE`) is a
  fixed constant, not input.
- **Tenant isolation is a database policy, not a convention.** The boundary used
  to be the filesystem: each gym had its own `nexusfit.db`, so a query physically
  could not reach another gym's rows. That guarantee is gone by construction once
  every gym shares one database, so it was re-established *inside* the database
  instead: every tenant table carries `tenant_id` and is under
  `FORCE ROW LEVEL SECURITY` with a `tenant_isolation` policy, and every unit of
  work runs in a transaction that sets `app.tenant_id` first. The application
  connects as `nexusfit_app`, which is `NOSUPERUSER` — a superuser bypasses every
  policy silently, so that attribute is as load-bearing as the policy itself.
  A transaction that fails to set the tenant sees **no rows** rather than all of
  them, because `current_setting('app.tenant_id', true)` returns NULL and a NULL
  comparison fails closed. The proof is
  `src/lib/db/postgres/rls.test.ts`, which asserts against a real Postgres that
  one tenant cannot read, write or address another tenant's rows by primary key,
  cannot escape through a `WHERE` clause, and that an unset tenant sees nothing.
  The honest limitation: this is one policy in one place instead of a filesystem
  boundary, and it depends on the role staying `NOSUPERUSER` — which is why
  `003_roles.sql` re-asserts that attribute on every migration rather than only
  at creation, and why a test asserts it.
- **Admin & staff auth** — legacy admin, legacy trainer, and named staff accounts
  all issue HMAC-SHA256 signed cookies backed by server-side `staff_sessions` rows
  (8 h TTL, checked on every request for expiry and revocation, timing-safe
  `DUMMY_SCRYPT_HASH` checks on missing accounts). Deleting/deactivating a staff
  account, rotating its password, or calling logout revokes the sessions immediately.
- **Member auth** — scrypt-hashed PINs, `timingSafeEqual` comparison, and an **HMAC-SHA256 signed, tenant-bound** session cookie (HttpOnly, `Secure` in production) that cannot be forged from a guessable member id or replayed against another gym. The cookie carries a random session id and absolute expiry; every member API checks `member_sessions`, so logout, per-device revocation, logout-all, PIN changes, member deletion and idle/absolute expiry take effect immediately.
- **Member session lifecycle** — default idle timeout 7 days, absolute lifetime 30 days (both configurable by env), at most 10 active sessions per member (oldest revoked first), `last_seen_at` written at most once per minute, and expired/revoked rows purged by the retention cron. Login/logout/revocation/idle-expiry events are audited. The member profile menu exposes all-device logout and the portal lists active devices with individual revoke buttons.
- **Staff permissions** — enforced server-side in `trainerRoute()`; UI tab hiding
  is only cosmetic. Permission changes apply on the next request without re-login.
- **Access control** — rotating HMAC-signed QR tokens (90 s), device-key
  authentication (supporting per-tenant `access_key_hash` with fallback to
  `ACCESS_CONTROL_KEY`), explicit entry/exit direction, DB-enforced anti-passback,
  duplicate/quick-re-entry tracking, a weekly admin alarm and audit logging of
  denied scans. The device key and token are never accepted through cookies.
- **Audit trail** — staff/admin logins, all staff-side writes and member session
  events (login, logout, logout-all, per-device revoke, idle expiry and
  oldest-session eviction) are appended to a tenant-scoped `audit_log` with
  actor, action, entity, details, IP and time. It is admin-only, retained 12
  months, and staff deletion anonymizes the actor fields.
- **Rate limiting** on the AI endpoint (per IP and per member), member login
  (per IP and per member code), admin/trainer login (per IP and email), kiosk
  check-in and lead submissions, using separate bounded IP and entity-identifier
  bucket maps so identifier flooding cannot evict IP limits.
- **No known-credential accounts in production** — the seeding helpers still gate
  the demo credentials on `NODE_ENV !== "production"` or an explicit
  `DEMO_MODE=1`/`SEED_DEMO_MEMBERS=1`, and `adminSeedPassword()` returns `null` in
  production rather than falling back to a known value. In the current build that
  guard is belt-and-braces rather than the only defence: the boot-time seeding
  entry point is not wired (see
  [Multi-tenancy](#multi-tenancy-many-gyms-one-deployment)), so a fresh database
  contains no accounts at all until an operator provisions a tenant. `NX-8492` /
  `1234` exists only in tests and the browser demo, not in a deployed instance.
- **Security headers** set globally in `next.config.ts`: HSTS (2 years, preload),
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: origin-when-cross-origin`, a `Permissions-Policy` that disables
  camera, microphone and geolocation, plus COOP, CORP,
  `X-Permitted-Cross-Domain-Policies: none`, `X-DNS-Prefetch-Control: off` and an
  enforced partial CSP (`base-uri 'self'`, `form-action 'self'`,
  `frame-ancestors 'none'`, `object-src 'none'`). A nonce-based `script-src` CSP
  remains a follow-up because Next injects inline RSC/bootstrap scripts.
- **CSRF defense-in-depth** — `SameSite=Lax` cookies plus `src/proxy.ts`, which
  rejects mutating `/api/*` requests when the browser `Origin` host does not match
  the request `Host`. `Host` is authoritative because it is the authority the server
  received; `x-forwarded-host` is only a fallback when `Host` is absent, so a proxy
  that rewrites `Host` must preserve the original one (Caddy does by default).
  Requests without `Origin` (access scanner, cron, server-to-server) pass through
  and rely on their own credentials.
- **Cookie hardening** — production session cookies use the `__Host-` prefix
  (`__Host-nexusfit_member_id`, `__Host-nexusfit_admin`,
  `__Host-nexusfit_trainer`, `__Host-nexusfit_staff`), which requires HTTPS,
  `Secure`, `Path=/` and no `Domain`, and prevents a sibling subdomain from
  overwriting them. Development/test keep the plain names so localhost works.
- **Supply-chain / CI** — GitHub Actions run dependency review, production
  `npm audit`, CycloneDX SBOM generation, Gitleaks, Semgrep, CodeQL and Trivy;
  Dependabot proposes weekly npm and Actions updates. See
  [`SECURITY.md`](./SECURITY.md), [`docs/security/`](./docs/security/README.md)
  and [`.github/workflows/security.yml`](./.github/workflows/security.yml).
  Local equivalents: `npm run audit:prod` and `npm run sbom`.
- **Startup security warnings** (`instrumentation.ts`) flag a missing or short
  `SESSION_SECRET`/`ADMIN_PASSWORD`/`TRAINER_PASSWORD`/`CRON_SECRET` and an
  accidental demo mode.
- **Backups are written `0600` and pruned by name** (a `pg_dump` archive contains
  member data, PIN hashes and staff password hashes). Both backup paths set
  `umask 077` before creating anything, and the non-Docker script writes to a
  `.part` file and renames only after a non-empty size check, so a killed job
  cannot leave a truncated file that a later "do we have a backup?" check counts.
  The dump runs as the privileged owner role: `pg_dump` sets `row_security = off`,
  which makes the unprivileged app role fail instead of writing an archive with
  rows filtered out by the tenant policy.
- **`poweredByHeader: false`** and **`console.*` stripped in production**.

**Privacy & cookies**
- Essential cookies: `nexusfit_member_id` (30 days) and `nexusfit_admin` /
  `nexusfit_trainer` / `nexusfit_staff` (8 hours), all HttpOnly + SameSite=Lax +
  Secure in production. In production the names carry the `__Host-` prefix (for
  example `__Host-nexusfit_member_id`); development/test use the plain names.
- Server-side member session records: a SHA-256 hash of the session id, created /
  last-seen / expiry timestamps, IP and user agent, used only for authentication,
  revocation and security review. The raw session id is never stored; expired and
  revoked rows are purged by the retention job.
- Consent-gated local storage: UTM parameters, saved plans and offline weight
  logs (`exercise_logs` syncs signed-in members' weight entries server-side and is
  included in GDPR export and cascade erasure).
  Theme/lite-mode preferences, the consent record and the member UI cache are
  functional storage disclosed in the privacy policy.
- The privacy policy defaults (sections 3, 5, 7, 8, 9, 10, 11 and 12) cover
  cookies, staff accounts, retention, deletion, the audit log, the always-loaded
  map and access-anomaly tracking. Existing saved configs receive the current
  mandatory cookie/retention/security sections plus any newly added sections.
- Member self-service export/erase; admin member delete and staff account delete
  are full erasure paths. `CONSENT_VERSION` is bumped to re-prompt after material
  policy changes.
- Audit history keeps action records for security/accountability for 12 months,
  including member login/logout/session-revocation events; a deleted staff
  account's actor name/email/id are anonymized. The privacy policy includes an
  explicit audit-log section (section 10).

---

## Testing

Vitest runs in a Node environment with the `@` → `src` alias. 64 files and 881
tests at the time of writing.

Database tests do not need a Postgres server. They run against
`@electric-sql/pglite` — a real Postgres compiled to WASM — created per file,
with the seven migrations applied from disk, so the schema, the policies and the
SQL under test are the ones production runs. `testDatabase.ts` installs the
in-process database as the process-wide pool (`setTestPool`) and clears the
per-tenant repository cache, which is what keeps two test files from sharing a
repository bound to a closed database. The production driver (`pg`) is the one
path this suite cannot exercise — see [Deployment](#deployment).

```bash
npm test                          # full suite
npx vitest run src/lib/session.test.ts   # one file
npm run check:docs                # docs-vs-code drift check
```

CI runs `audit`, `lint`, `typecheck`, `test`, `demo:build`, `check:docs` and `build`
on every push and pull request via Gitea/Forgejo Actions — see `docs/CI.md` for the
runner setup. GitHub Actions additionally builds and deploys the static demo to Pages
on every push to `main` (`.github/workflows/pages.yml`).

**Security & session**

| Test file | Coverage |
|---|---|
| `src/lib/session.test.ts` | HMAC signing/verification for member, legacy trainer and staff cookies; tamper and cross-tenant rejection. |
| `src/lib/memberSessions.test.ts` | Server-side sessions: the raw session id is never stored, idle/absolute expiry, revocation. |
| `src/lib/sameOrigin.test.ts` | CSRF proxy helper: mutating-method detection, `Host`-first trusted host with an `x-forwarded-host` fallback, spoofed `x-forwarded-host` rejected, `Origin: null` and malformed origins rejected. |
| `src/lib/geminiModel.test.ts` | `GEMINI_MODEL` resolution: default on unset/blank, well-formed ids accepted, path-escaping values rejected, env read, endpoint construction. |
| `src/lib/passwordHash.test.ts` | scrypt hash/verify round-trip and `timingSafeEqual` comparison. |
| `src/lib/rateLimit.test.ts` | Fixed-window limiter behaviour and `getClientIp()` header precedence. |
| `src/lib/staffPermissions.test.ts` | Permission keys, defaults, normalisation and role checks. |
| `src/lib/accessToken.test.ts` | Rotating QR access tokens: signing, expiry and tamper rejection. |
| `src/lib/aiSafetyHarness.test.ts` | Medical/out-of-scope guardrails, including accented Greek spellings that the rule patterns must still match. |
| `src/lib/consent.test.ts` | Cookie-consent record persistence and versioning. |

**Data layer & tenancy**

Every file below runs against PGlite with the real migrations applied.

| Test file | Coverage |
|---|---|
| `src/lib/db/postgres/rls.test.ts` | The tenant boundary itself: migrations apply cleanly and are re-runnable, `FORCE` (not just `ENABLE`) is set on every tenant table, a tenant sees only its own members, cannot read another's row by primary key, cannot write one, sees nothing when no tenant is set, cannot escape via a `WHERE` clause, stays inside its boundary across many sequential tenants, and is denied DDL as the app role. |
| `src/lib/canonicalUrl.test.ts` | Canonical origin resolution: uses the request host over the build-time constant, honours `x-forwarded-host`, defaults to https, and refuses IP literals, `localhost`, path-bearing and malformed hosts rather than reflecting them into `<link rel=canonical>`. |
| `src/lib/images.test.ts` | Profile-picture normalisation against real images: bounds the long edge without upscaling, keeps the aspect ratio, always emits JPEG even from PNG, applies EXIF orientation before stripping it (a photo stored sideways is the classic bug), removes GPS metadata, and rejects text, SVG, empty and oversized uploads. |
| `src/lib/db/postgres/roleGuard.test.ts` | The boot guard that refuses to serve if the app is connected as a superuser: passes for the NOSUPERUSER role, fails with a message naming the tenant-boundary consequence, fails closed when the role cannot be read, memoises, and drives `/api/health` to 503 so the Compose healthcheck drains the container. |
| `src/lib/db/postgres/avatarsPg.test.ts` | Avatar storage on Postgres: one row per member replaced on re-upload, metadata readable without loading bytes, deletion, the foreign-key cascade that removes a photo when a member is erased, and that one tenant cannot read another's picture by exact member id. |
| `src/lib/db/postgres/repository.test.ts` | The assembled `Repository`: every surface is callable (nothing `undefined`), a member is driven through several surfaces in one flow, separately-written surfaces stay inside their tenant, and one failing surface does not poison the others. |
| `src/lib/db/postgres/membersPg.test.ts` | Members, identity, sessions and logs: PIN hashing with the hash never returned, malformed payloads rejected rather than thrown, two gyms holding the same member code, a PIN change revoking every session while a rename does not, the session cap under concurrent logins, GDPR erasure cascading to leads, plan JSONB exported as an object, and numeric weight round-trip. |
| `src/lib/db/postgres/visitsPg.test.ts` | Occupancy and access: counting only open/fresh/recently-active visits, configured capacity and idle window, a zero idle timeout meaning "disabled" rather than "instant", check-in/check-out, re-entry cooldown, stale closing and access-event purges. |
| `src/lib/db/postgres/staffPg.test.ts` | Staff accounts and sessions: the public projection never carrying a hash, duplicate email refused within a tenant but allowed across tenants, partial patches, `updated_at` bumped, deactivation and password rotation revoking live sessions while a cosmetic change does not, and delete revoking in the same transaction. |
| `src/lib/db/postgres/contentPg.test.ts` | The content surface end to end: config defaults for a tenant that never saved one, an update round-tripping, a mandatory legal disclosure surviving the database, the template-address migration still firing, a patch applied over the merged config rather than the raw row, and the floor plan's gzip/BYTEA round-trip including "an empty payload is a plan, not no plan". |
| `src/lib/db/postgres/configPg.test.ts` | The config merge in isolation (it is pure, so this does not need rows): defaults, saved configs spread over them, mandatory legal titles forced, custom sections preserved and unknown ones appended last, the old template address migrated, a custom address neither migrated nor given the template's coordinates, and a hidden coordinate serialised as an absent key rather than `null`. |
| `src/lib/db/postgres/floorPlanPg.test.ts` | The payload container: the documented 3-byte `NF` + tag envelope, binary and empty round-trips, and hostile input — unknown tag, wrong magic, short blob, non-gzip body, truncated stream, and both a declared and an actual size past the 8 MB cap — returning `null` without throwing or allocating. |
| `src/lib/tenants.test.ts` | The registry: mapping a domain to its tenant (case and port normalised), fallback to `default`, duplicate ids and taken domains refused, the production `ADMIN_PASSWORD` requirement, cross-tenant data isolation (members, config, authentication, and a row hidden even by exact id), the cache answering repeated lookups without a query and still resolving after the database goes away, and idempotent default-tenancy seeding. |
| `src/lib/subscription.test.ts` | Subscription/tier gating for premium features. |

Audit, leads and media have no dedicated test file: they are exercised through
`repository.test.ts` and the route tests. That is a coverage gap, not a claim.

**Domain logic**

| Test file | Coverage |
|---|---|
| `src/lib/aiWorkoutEngine.test.ts` | Exact day count (3/4/5/6), split per frequency, day renumbering for cycled 5–6 day splits, 4-vs-3 sets by session length, goal-driven reps/rest, shoulder-injury exercise exclusion. |
| `src/lib/aiAgentChat.test.ts` | Offline chat engine: injury, exercise and nutrition branches. |
| `src/lib/occupancyAnalytics.test.ts` | Weekday/hour bucketing, averages and quietest/busiest hour selection. |
| `src/lib/barcode.test.ts` | Barcode value normalisation. |
| `src/lib/maps.test.ts` | Directions URL construction per platform. |
| `src/lib/storage.test.ts` | localStorage helpers and their consent gating. |
| `src/lib/auth.test.ts` | Client member-session storage and plan-history writes (including the quota/private-mode failure path). |

**Gym floor plan module** (`src/modules/gym-floor-plan` — portable, no host imports)

| Test file | Coverage |
|---|---|
| `src/modules/gym-floor-plan/model.test.ts` | Plan and floor CRUD, grid resize (out-of-bounds cells discarded, `countCellsOutsideBounds` for the confirmation dialog), category CRUD with explicit reassignment of affected cells, cell and paint operations, validation and limits, canonical serialization and the schema-version migration loop. |
| `src/modules/gym-floor-plan/render.test.ts` | Pure render model: CSS Grid template, WCAG contrast-safe ink, pattern backgrounds, legend with the fixed void entry, screen-reader floor summary. |
| `src/modules/gym-floor-plan/wire.test.ts` | Schema v2 wire format: run-length token rows, the v1 → v2 migration (a hand-written v1 record loads to the identical plan) and malformed-input handling. |
| `src/modules/gym-floor-plan/wire-size.test.ts` | Regression guard on encoded size: the run-length format stays far smaller than the dense v1 shape on realistic mostly-empty plans and does not blow up on the worst case (every square painted). |
| `src/modules/gym-floor-plan/wireBinary.test.ts` | Schema v3 packed binary format: 24-byte header with magic/version/length/FNV-1a checksum, 2-bit cell kinds with a per-plan category index width, a zero-cost label side table, rejection of truncated or tampered payloads, the v1 → v2 → v3 migration chain, and the measured v2-vs-v3 byte table. |
| `src/components/GymFloorPlan.test.tsx` | Public read-only display: renders the legend and every square for a plan, renders nothing for `plan: null` or an invalid payload, floor tabs. |
| `src/components/admin/FloorPlanTab.test.tsx` | Admin editor: load/save/clear against `/api/admin/floor-plan`, dirty flag survives a rejected save, validation issues surface, a paint stroke issues one update. |
| `src/components/auth/LoginModal.test.tsx` | Member login: a wrong PIN, a 429 from the rate limiter, a 500 and a 200 with no member all surface an error instead of stopping the spinner in silence. |
| `src/components/dashboard/MemberPortalPage.test.tsx` | Member portal tabs, the four stat cards, and the export/erase paths, including the 401 session-expired handling. |
| `src/components/member/MemberSessionsCard.test.tsx` | Active devices: per-session revoke and logout-all, so one wrong click cannot log every device out. |
| `src/components/CheckInKiosk.test.tsx` | Entrance tablet: PIN check-in/out replies and the failure copy a member actually sees. |
| `src/components/MemberCheckIn.test.tsx` | Member check-in card: an explicit expired subscription closes the card, while a failed status read no longer tells an active member to renew. |
| `src/components/Navbar.test.tsx` | Nav links and anchors follow the config, including the conditional announcements entry. |
| `src/components/Announcements.test.tsx` | Renders only when the owner has announcements, and shows each level. |
| `src/components/Pricing.test.tsx` | Both pricing cards resolve from the config (base and base-plus-assistant), the billing-period switch, the add-on difference, and the discount percentage per period. |
| `src/components/Timetable.test.tsx` | Day filters and the class list for the selected day. |
| `src/components/Exercises.test.tsx` | Exercise search and muscle-group filtering. |
| `src/components/admin/MembersTab.test.tsx` | Admin member CRUD: create, the `hasAIAccess` flag, blank-field guard, delete, and the access-monitor flag. |
| `src/components/admin/LeadsTab.test.tsx` | Admin leads: status transitions, delete, and refresh. |
| `src/components/admin/StaffTab.test.tsx` | Admin staff accounts: create, permissions and deactivation. |
| `src/components/admin/AccessTab.test.tsx` | Admin access-control alarms and the flagged members. |
| `src/components/status/StatusPage.test.tsx` | The 401/403/404/500 shell, the way home, and the gym identity. |
| `src/components/floor-plan/api.test.ts` | Client for the floor-plan endpoints: response mapping, 304 and `invalid` handling, and the 400 issue shape surfaced as a typed error. |
| `src/components/floor-plan/cellStyle.test.ts` | Brush → cell and brush → style mapping, the `--fp-*` theme properties, and grid/cell inline styles. |
| `src/components/floor-plan/dimensions.test.ts` | Grid dimension parsing and bounds errors, and the axis label used by the size controls. |
| `src/components/floor-plan/labels.test.ts` | Greek labels, the square-count declension in both grammatical cases, and the curated colour palette. |
| `src/lib/db/postgres/membersPg.test.ts` | Members, identity, sessions and logs: PIN hashing, a PIN change revoking every session while a rename does not, the session cap under concurrent logins, GDPR erasure cascading to leads, and JSONB plan export. |
| `src/lib/db/postgres/visitsPg.test.ts` | Occupancy and access: check-in/check-out, the one-open-visit-per-member constraint under a real race, re-entry cooldown, idle and stale closing, and access-event purges. |
| `src/lib/db/postgres/staffPg.test.ts` | Staff accounts and sessions: CRUD with permission JSON, password rotation revoking live sessions, and the hash never reaching the admin projection. |
| `src/lib/db/postgres/configPg.test.ts` | Gym config merge: forced legal-disclosure titles, preserved custom sections, appended defaults, and the template-address migration. |
| `src/lib/db/postgres/contentPg.test.ts` | Notifications, leads and content: idempotent generation by dedupe key, read/unread transitions, and lead status flow. |
| `src/lib/db/postgres/floorPlanPg.test.ts` | The floor-plan payload: gzipped BYTEA round-trip, format envelope, and the corrupt-row path returning no plan rather than throwing. |
| `src/lib/db/postgres/repository.test.ts` | The assembled repository: every surface callable rather than `undefined` (a silently dropped factory would still type-check at the call site), a member driven across visits/audit/config in one flow, cross-tenant isolation between surfaces written independently, and one failing surface not poisoning the others. |
| `src/lib/db/postgres/rls.test.ts` | Tenant isolation against a real Postgres (PGlite): one tenant cannot read, write or address another's rows, an unset tenant sees nothing, the boundary survives many sequential transactions, and the app role is denied DDL. Also asserts `FORCE ROW LEVEL SECURITY` on every tenant table — without it the table owner bypasses every policy. |
| `src/components/floor-plan/stroke.test.ts` | Pure Bresenham stroke: a dragged stroke covers the expected squares and a single point stays a single cell. |
| `src/modules/gym-floor-plan/renderSvg.test.ts` | SVG scene: one merged path per appearance rather than per square, correct fills, the fixed void colour, the summary emitted exactly once, the label-size threshold on both sides, and hit-testing at the corners and outside the grid. |
| `src/components/floor-plan/FloorPlanCanvas.test.tsx` | Renderer component: the map is one `<svg>` (not one node per square), pointer drags resolve to squares through the element box, and the single focus target keeps keyboard painting working. |
| `src/components/floor-plan/theme.test.ts` | CSS-variable → hex adapter: `"R G B"` triples, `r,g,b`, existing hex, and the per-field fallback when a variable is missing. |

**API & client**

| Test file | Coverage |
|---|---|
| `src/lib/api.test.ts` | `adminRoute` guard: rejects missing/tampered cookies (`401`), passes authenticated requests, wraps handler throws into a `500` envelope; tenant isolation. |
| `src/app/api/floor-plan/route.test.ts` | Public floor-plan endpoint: null when unsaved, validated plan + `updatedAt`, `invalid: true` instead of unvalidated data, the shared-cache headers and the weak-`ETag` `304` path. Writes through the codec seam, so it pins the byte path the repository actually stores. |
| `src/app/api/floor-plan/codec.test.ts` | The codec seam: `encode`/`decode` round-trip, canonical bytes on encode, the module's issues (never a throw) for garbage, non-UTF-8 and semantically invalid bytes, both accepted input shapes, and the audit/log description helper. |
| `src/app/api/admin/floor-plan/route.test.ts` | Admin floor-plan CRUD: the `adminRoute` guard, editor read shape (including `invalid`), validate-and-canonicalize on `POST` (extras stripped, string form accepted), `400` with the module's issues, no overwrite on invalid input, idempotent `DELETE` and the audit write. |
| `src/app/api/ai-agent/chat/route.test.ts` | Member AI chat endpoint: `401`/`403`/`400`/`429` enforcement, deterministic local fallback, sanitized multi-turn history, and `x-goog-api-key` header delivery without URL `?key=`. |
| `src/lib/demoMockApi.test.ts` | Demo mock API: config, demo login, plan persistence across logins, export attachment, erasure, lead submissions. |
| `src/lib/demoApp.test.tsx` | The React demo shell end-to-end against the mock API (jsdom). |

### Docs drift check

`npm run check:docs` (`scripts/check-docs-drift.mjs`) compares the documentation
against the code:

- **hard** — a documented env var that nothing reads, a documented npm script that
  does not exist, an npm script the README never mentions, a broken relative link,
  or a variable in `deploy/.env.production.example` missing from the env table;
- **soft** — code that exists but the docs have not caught up with yet (an
  undocumented env var, `src/lib` module, test file, route method or table).

Soft findings are reported but do not fail the run; `--strict` turns them into
failures. Run it after touching env vars, scripts, routes or the schema.

---

## Deployment

Three supported paths, all detailed in `deploy/DEPLOYMENT_GUIDE.md`.

> **What is and is not verified.** The Postgres cutover has been exercised
> through the test suite against an in-process Postgres (PGlite), which runs the
> real migrations, the real policies and the real SQL. It has **not** been
> exercised over a TCP connection to a live `pg` server, and the Docker Compose
> stack below has **not** been brought up end-to-end against a real Docker
> daemon. Both are believed correct and neither is proven here; treat the first
> deploy as a rehearsal on a throwaway host, not as a cutover.

**Docker Compose (recommended for a VPS)** — `deploy/docker-compose.yml` brings up
six services:

- `postgres` — `postgres:17-alpine`, no published port, on the named volume
  `nexusfit_pgdata`. Its first-boot init script creates the `nexusfit_app` role
  with a password; the role's *attributes* are then owned by `003_roles.sql`.
- `migrate` — a one-shot service built from the same image, running
  `node scripts/migrate.mjs` as the privileged owner role. `restart: "no"`, and
  the app waits for it to exit 0, so a failed migration stops the deploy instead
  of half-serving it.
- `nexusfit_app` — the app built from `deploy/Dockerfile` (multi-stage
  `node:26-alpine`, runs as a non-root user, executes the standalone `server.js`),
  bound to `127.0.0.1:3000`. It owns **no** local state: no data volume, no data
  directory. It has a `/api/health` healthcheck and capped Docker logs.
- `caddy` — TLS termination, compression and reverse proxy on ports 80/443
  (`deploy/Caddyfile`).
- `db_backup` — a sidecar built `FROM postgres:17-alpine` so `pg_dump` always
  matches the server major version. Writes one `pg_dump -Fc` archive daily and
  keeps 14 days.
- `retention_cron` — calls the GDPR retention endpoint daily.

Required secrets are enforced by compose (it refuses to start without them); copy
`deploy/.env.production.example` to `deploy/.env` and fill it in. `.dockerignore`
keeps `deploy/backups/`, `.env` files and local artifacts out of the image.

```bash
cp deploy/.env.production.example deploy/.env   # fill in the values
docker compose --env-file deploy/.env -f deploy/docker-compose.yml up -d --build
docker compose --env-file deploy/.env -f deploy/docker-compose.yml logs -f nexusfit_app
```

Step-by-step Hetzner notes (DNS, firewall, updates, restore) are in
[`deploy/HETZNER.md`](./deploy/HETZNER.md).

**PM2 (bare-metal)** — `deploy/ecosystem.config.js` runs `next start` in cluster
mode across all cores. `DATABASE_URL` comes from the environment, never from that
committed file, and it must name `nexusfit_app`. `deploy/start.sh` runs
`npm run db:migrate` with `MIGRATION_DATABASE_URL` before the build, because the
app role cannot apply DDL. Raising `instances` is a capacity decision with two
real costs, both documented in the file: the rate limiter is per-process (so a
documented limit becomes N× the limit), and each worker opens its own pool
(`instances × DATABASE_POOL_MAX` connections).

**Serverless (Vercel and similar)** — there is no filesystem path to point at a
database any more, so the old `SQLITE_DATA_DIR=/tmp` workaround is gone. A
serverless deployment now needs a Postgres reachable from the function, and it
needs the migrations applied beforehand, from somewhere that is not a request:
the app role has no DDL. Treat a serverless deploy as a **smoke test only** —
cold starts and per-invocation connection churn are a poor fit for a pooled
`pg` client, and nothing here has been tuned for it.

1. Import the repository in Vercel (framework is auto-detected as Next.js;
   `engines.node` pins Node 26).
2. Set `DATABASE_URL` (the `nexusfit_app` DSN) and `SESSION_SECRET` (at least 16
   chars), plus optionally `GEMINI_API_KEY` and `NEXT_PUBLIC_SITE_URL`.
3. Apply the migrations from outside the deployment —
   `DATABASE_URL=<owner DSN> npm run db:migrate` — and provision at least one
   tenant with `npm run tenant:create`.
4. Environment variables are only read by a new deployment: after changing them,
   redeploy (`Deployments → ⋯ → Redeploy`) or push a commit.
5. Open `/admin` with the admin password of the tenant you provisioned. If the
   logs contain `ADMIN_PASSWORD is not set`, the variable did not reach that
   deployment.

For durable data, use Docker Compose (above) — Postgres is no longer a thing you
can swap in later; it is the only data store.

`.next/standalone/` plus `npm run serve:prod` embed only the files the server needs,
so no `node_modules` install is required at runtime.

**GitHub Pages (interactive demo)** — `.github/workflows/pages.yml` builds `site/`
with Vite and deploys it to
[evangelosmoschou.github.io/NexusFit](https://evangelosmoschou.github.io/NexusFit/).
The demo answers every `/api/*` request in the browser via `site/src/mockApi.ts` and
persists data in `localStorage`; it deliberately has no server-side functionality.

---

## Known Gaps & Roadmap

- **Boot-time tenant seeding is not wired** — `seedDefaultTenant()` exists in
  `src/lib/tenants.ts` and is exercised by tests, but nothing calls it from the
  application entry points. On a database provisioned only by `db:migrate` there
  is no `default` tenant row, so admin login answers `503` until one is created
  with `npm run tenant:create`. This is a defect, not a design choice; the
  [Multi-tenancy](#multi-tenancy-many-gyms-one-deployment) section documents the
  workaround.
- **No SQLite export path** — the SQLite implementation is deleted and no export
  tool replaced it. Moving an existing deployment across is a manual runbook
  (see [Migrating from SQLite](#migrating-from-sqlite)); there is no script,
  flag or compatibility shim.
- **RLS depends on the deployment** — isolation holds only while the application
  connects as a `NOSUPERUSER` role. `003_roles.sql` re-asserts the attribute and
  `rls.test.ts` checks the policy, but nothing verifies the *production* DSN's
  role at boot: a `DATABASE_URL` that names the owner or `postgres` silently
  serves every tenant every other tenant's rows. `deploy/start.sh` warns on a DSN
  that does not look like `nexusfit_app`, and `deploy/migrate.mjs` refuses a
  superuser unless explicitly allowed — the app itself does not check.
- **One-time synchronous hashing** — login verification and member creation use
  async `scrypt`; the tenant provisioning paths in `tenants.ts` still hash
  synchronously (`hashPinSync`), which is acceptable for a CLI and a seed but
  would block the event loop if it ever moved onto a request path.
- **In-memory rate limiting** — resets on restart and is per-process, so it does
  not hold under a PM2 cluster or multiple containers. This mattered less when
  SQLite forced a single writer; Postgres removes that limit, so scaling out now
  silently multiplies every documented rate limit. `deploy/ecosystem.config.js`
  says so where an operator will read it.
- **Theme preview control** — visible by default while a theme is being chosen;
  the Docker build hides it unless built with `NEXT_PUBLIC_THEME_PREVIEW=1`.
- **CSP is partial** — `base-uri`, `form-action`, `frame-ancestors` and
  `object-src` are enforced; a full nonce-based `script-src` policy is still
  pending because Next injects inline RSC/bootstrap scripts.
- **No MFA yet** — admin/staff authentication is password-only. MFA/WebAuthn is
  deliberately deferred; no fake or placeholder second factor is shipped. The
  existing controls are scrypt hashes, per-IP/email rate limits, short-lived
  sessions, DB-checked staff accounts and immediate session invalidation on
  delete/deactivate/password change.
- **TLS per gym is manual** — a new gym's domain must be added to the reverse
  proxy configuration (Caddy issues the certificate automatically once listed).
- **Local plan storage is per-device** — a member's plans live in `localStorage` and are
  only mirrored server-side when logged in; a new device starts empty until logged in.

---

## License

Released under the **GNU Affero General Public License v3.0** — see
[LICENSE](./LICENSE). In short: you may use, modify and self-host the code, but if
you run a modified version as a network service you must offer its source to the
users of that service (AGPL §13).

A **commercial license** is available for organisations that need to use or host a
modified version without the AGPL's source-disclosure obligations — contact the
maintainer through the repository's issue tracker.

The AGPL covers the source code only. The "NexusFit" / "Nexus Athletics" names,
branding, marketing copy and sample gym content are **not** licensed; re-brand and
replace the sample content before deploying publicly. See [NOTICE](./NOTICE).

---

## Reference

- `docs/MONITORING.md` — uptime probes, log rotation, and `pg_dump` backup/restore.
- `docs/CI.md` — CI pipeline and Gitea/Forgejo runner setup.
- `docs/features/postgres-kubernetes-design.md` — the design behind the tenancy
  model. Read the tenancy section; the Kubernetes half was never built.
- `docs/features/gym-floor-plan.md` — the portable floor-plan module and its codec.
- `docs/50_RULES_WEBSITE_CHECKLIST.txt` — the design/quality checklist this project follows.
- `SECURITY.md` — vulnerability disclosure and response policy.
