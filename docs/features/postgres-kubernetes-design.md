# Postgres adapter + Kubernetes: design

Status: **proposal, partly shipped.** The adapter and the tenancy model it
recommends (Option A — one schema, `tenant_id` on every table, enforced by Row
Level Security) were implemented: see `src/lib/db/postgres/` and the six
migrations beside it, with `rls.test.ts` as the isolation proof this document
asks for in Section 3. The **Kubernetes half was not built** — there is no Helm
chart, no k3d smoke test and no `test-postgres` CI job in this repository.

Everything below is the original proposal, kept as the record of why the tenancy
model was chosen; read Sections 1–4 and 11 as the reasoning, and the sections
that assume a two-backend, opt-in world (`DATABASE_URL` unset means SQLite,
Section 5, and the "two migration systems" risk in Section 11) as **superseded**:
SQLite was deleted, so Postgres is the only backend and there is one migration
system.

## 1. Goal and non-goals

**Goal.** Add a Postgres implementation of the existing `Repository` interface,
selectable at runtime, and a Helm chart that runs the app on a local k3d/kind
cluster. Both are **opt-in**: `DATABASE_URL` unset means SQLite and Docker
Compose exactly as today, which is what the gym actually runs on.

**Non-goals.** No multi-replica production deployment. No managed cloud cluster.
No change to how a gym is onboarded. No change to the default hosting path.

**What "proof of competence" means here.** Not "we wrote YAML". It means: the
seam was already real, a second backend was added without touching 136 call
sites, the tenancy model was made explicit rather than left implicit in a
filesystem, and CI keeps both paths honest.

## 2. What exists today (measured, not assumed)

| Fact | Value |
|---|---|
| `Repository` interface methods | **72** |
| `getRepository()` call sites outside the data layer | **136** |
| Direct SQLite imports outside `src/lib/db/` | **3**, all in test files |
| Tables | **15** |
| SQLite-only SQL constructs | **33** — 13 `BLOB`, 8 `PRAGMA table_info`, 3 `INSERT OR IGNORE`, 1 `AUTOINCREMENT`, 8 pragmas to delete |
| Columns carrying a tenant id | **0** |

The important one is the last: **isolation today is the filesystem.** Each gym
gets its own `.db` file (`data/tenants/<id>.db`), so no query filters by tenant
because it cannot reach another gym's file. That property does not survive
moving to one shared database, and is the single most dangerous part of this
change.

## 3. Tenancy: the decision that matters

Three options, and the choice is not reversible cheaply.

### Option A — one schema, `tenant_id` on every table, enforced by RLS

Every table gains `tenant_id TEXT NOT NULL`. Row Level Security policies restrict
each connection to one tenant, set from a session variable per transaction:

```sql
-- conceptually, not final SQL
SET LOCAL app.tenant_id = 'gym-a';
```

Policies reference `current_setting('app.tenant_id')`. Application code keeps
calling `getRepository(tenantId)`; the repository sets the variable at the start
of each transaction and the database enforces the boundary.

**Pros:** correct isolation, cross-gym reporting becomes possible later, one
connection pool, real K8s scaling.
**Cons:** every table changes; forgetting `SET LOCAL` silently returns zero rows
(fail-closed, which is the right direction); pooled connections need the variable
reset — a leak between tenants is the catastrophic failure mode.

### Option B — one schema, `tenant_id`, enforced only by the application

Same columns, no RLS. Every query carries `WHERE tenant_id = $1`.

**Pros:** simpler, portable to any Postgres.
**Cons:** one forgotten `WHERE` is a cross-tenant data leak. With 72 hand-written
methods that is not hypothetical.

### Option C — schema per tenant

`gym_a.members`, `gym_b.members`. Search path per connection.

**Pros:** strong isolation, no column changes.
**Cons:** DDL per tenant, awkward migrations across N schemas, poor fit for a
pooler.

### Recommendation: **Option A (RLS)**

Because the current guarantee is *structural* — a query physically cannot reach
another tenant — replacing it with a *convention* (Option B) is a security
regression dressed up as a migration. RLS keeps the guarantee structural, in the
database, where the current one lives.

I would add a test that proves it: connect as tenant A, attempt to read tenant B's
member by id, expect zero rows. That test is the deliverable, not the policy.

## 4. Schema translation

| SQLite | Postgres | Note |
|---|---|---|
| `TEXT PRIMARY KEY` (uuid-ish strings) | `TEXT PRIMARY KEY` | unchanged; ids are app-generated |
| `INTEGER` ids + `AUTOINCREMENT` | `GENERATED ALWAYS AS IDENTITY` | one site |
| `INTEGER` booleans (`has_ai_access`, `active`) | `BOOLEAN` | conversion in the adapter, or migrate the column |
| `TEXT` ISO-8601 timestamps | `TIMESTAMPTZ` **(recommended)** | see risk below |
| `BLOB` (13) | `BYTEA` | mechanical |
| JSON in `TEXT` (`permissions`, `details`, `plan_json`) | `JSONB` **(recommended)** | enables querying audit details; adapter parses |
| `INSERT OR IGNORE` (3) | `ON CONFLICT DO NOTHING` | |
| `PRAGMA table_info` (8) | `information_schema.columns` | only used by migrations |
| `PRAGMA journal_mode/busy_timeout/foreign_keys/synchronous` | delete | pool/DSN handles it |

### The timestamp decision

Today every timestamp is `TEXT` holding an ISO-8601 string. Two choices:

- **Keep `TEXT`.** Zero code change in ~40 places, sorting still works
  lexicographically for ISO-8601. But you lose range queries, `now()` arithmetic,
  and it is the kind of thing a reviewer notices.
- **`TIMESTAMPTZ`.** Correct, but the adapter must convert at both boundaries and
  every comparison in `src/lib/db/**` must be re-checked. This is the largest
  single source of subtle bugs in the port.

**Recommendation: `TIMESTAMPTZ`, converted entirely inside the Postgres adapter**
so `Repository` keeps returning ISO strings and no caller changes. The conversion
is one pair of helper functions applied at every read/write, with a test asserting
round-trip fidelity across DST boundaries.

## 5. Runtime selection

```ts
// src/lib/db/index.ts
export function getRepository(tenantId = DEFAULT_TENANT_ID): Repository {
  // cached per tenant, as today
  const factory = process.env.DATABASE_URL
    ? createPostgresRepository
    : createSqliteRepository;
  ...
}
```

- One image, one build, no feature flag beyond the env var.
- `getRepository` is already the only entry point (136 call sites), so this is a
  one-file change.
- Startup validation: if `DATABASE_URL` is set but unreachable, **fail fast at
  boot** rather than serving errors — a half-up deployment is worse than a
  crashed one.

## 6. Migrations

SQLite today applies DDL in `initializeDatabase()` on boot, idempotently. That
model does not survive multiple processes: two pods running `CREATE TABLE IF NOT
EXISTS` plus an `ALTER` is the class of race already seen in `tenants.ts`.

Postgres needs **versioned, ordered, single-writer** migrations:

- a `schema_migrations` table with one row per applied version
- a **Kubernetes `Job`** (Helm pre-install/pre-upgrade hook) that runs them, so
  exactly one runner exists and the app pods only start after it succeeds
- the SQLite path keeps its current boot-time migration untouched

This is the clearest example of the K8s work being *earned* rather than
decorative: imperative boot-time DDL is a single-process assumption, and
orchestration removes it.

## 7. Backup and restore

`deploy/backup.mjs` runs `VACUUM INTO` against SQLite files. That has no Postgres
equivalent and must not silently do nothing.

Plan: the Postgres path documents and ships `pg_dump -Fc` on the same schedule,
with a restore-drill script. **A backup nobody has restored is not a backup** —
so the deliverable includes a test that dumps, restores into a scratch database
and asserts row counts match.

## 8. Kubernetes layout

```
deploy/k8s/
├── Chart.yaml
├── values.yaml                 # image, replicaCount: 1, resources, DSN secret
├── templates/
│   ├── deployment.yaml         # probes on /api/health, non-root, readOnlyRootFilesystem
│   ├── service.yaml
│   ├── ingress.yaml            # replaces Caddy's TLS termination
│   ├── migrate-job.yaml        # pre-upgrade hook, single writer
│   ├── cronjob-retention.yaml  # replaces the retention_cron container
│   └── cronjob-backup.yaml
└── README.md                   # "k3d bring-up in 5 commands"
```

Deliberately **`replicaCount: 1`** and documented as such. Scaling to N requires
the media blobs to leave the database and the rate limiter to leave process
memory; claiming otherwise would be dishonest. The chart structure makes that
visible rather than hiding it.

Verification: a CI job (or a local `make` target) that runs `k3d cluster create`,
`helm install`, waits for rollout, curls `/api/health`, exercises one
authenticated read, then tears down.

## 9. CI

| Job | Purpose |
|---|---|
| existing | SQLite path, unchanged |
| `test-postgres` | full suite against a Postgres service container, `DATABASE_URL` set |
| `chart-lint` | `helm lint`, `kubeconform`, `kube-linter` |
| `smoke-k8s` | k3d up → install → health check → tear down |

The `test-postgres` job is what stops the adapter rotting. Without it this is a
one-off artefact; with it, it is maintained.

## 10. Sequencing

| # | Step | Gate |
|---|---|---|
| 1 | Postgres schema + migrations + RLS, no adapter yet | migration tests green, RLS test proves isolation |
| 2 | `postgresRepository.ts` behind `DATABASE_URL` | **the existing 847 tests pass unchanged** |
| 3 | CI `test-postgres` matrix | both backends green on every push |
| 4 | backup/restore + restore drill | round-trip test |
| 5 | Helm chart + k3d smoke | rollout + health |
| 6 | README: why it exists, why it is off by default | honest framing |

Steps 1–2 are the substance. 5 is the badge that makes it legible.

## 11. Risks

| Risk | Mitigation |
|---|---|
| **RLS setting leaks between pooled connections** | set with `SET LOCAL` inside a transaction; a test that runs 50 concurrent tenants and asserts no bleed |
| **Postgres adapter rots with no real users** | the CI test-postgres job is the user |
| **Timestamp conversion bugs** | conversion confined to the adapter, round-trip test incl. DST |
| **Two migration systems to maintain** | SQLite keeps its boot migration untouched; Postgres gets versioned ones. They share the table list, so a schema change must touch both — add a test that fails when the two schemas diverge. |
| **Scope creep into a rewrite** | the 136 call sites do not change; if a step wants to touch them, the design is wrong |

## 12. Open questions for you

1. **RLS or application-enforced tenancy?** I recommend RLS; it is more work but
   it preserves the guarantee you have today.
2. **`TIMESTAMPTZ` or keep ISO `TEXT`?** I recommend `TIMESTAMPTZ`; the cost is
   concentrated in the adapter.
3. **`JSONB` for `permissions`/`details`/`plan_json`?** I recommend yes;
   otherwise the port is purely mechanical and gains nothing.
4. **Does the default gym ever move to Postgres?** If not, be explicit in the
   README that it is a supported-but-unused path, and the CI job is its only
   consumer. That is a legitimate choice, but it should be stated, not implied.
