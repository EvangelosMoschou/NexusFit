# NexusFit — Documentation

Operational and design documentation for the NexusFit platform.

- [CI.md](./CI.md) — Gitea/Forgejo Actions pipeline and runner setup.
- [MONITORING.md](./MONITORING.md) — uptime probes, log rotation and backup/restore.
- [features/gym-floor-plan.md](./features/gym-floor-plan.md) — the portable
  floor-plan module: format, codec and integration notes.
- [features/postgres-kubernetes-design.md](./features/postgres-kubernetes-design.md)
  — the design that chose the tenancy model (one schema, `tenant_id` on every
  table, Row Level Security). It is a proposal document: Sections 1–4 and the
  tenancy decision describe what shipped, while the Kubernetes/Helm half (Sections
  8–10) was **not** built — there is no chart in this repository.
- [security/](./security/README.md) — vulnerability disclosure and supply-chain/CI
  security gates (Gitleaks, Semgrep, CodeQL, Trivy, SBOM, dependency review).
- [50_RULES_WEBSITE_CHECKLIST.txt](./50_RULES_WEBSITE_CHECKLIST.txt) — the design and
  quality checklist this project follows.

## Running the app

From the repository root:

```bash
npm run db:migrate                 # apply the Postgres schema (privileged DSN)
npm run dev                        # development (http://localhost:3000)
npm run build && npm run start     # production
npm test                           # unit tests, no database server needed
```

`DATABASE_URL` is required. The application connects as `nexusfit_app`
(`NOSUPERUSER`, DML only) and cannot create or alter its own schema, so
migrations are a separate step — see the root README's
[Data Layer](../README.md#data-layer-postgres) section for the two-role model and
why both halves of the row-level-security guarantee are required.

There is no `data/` directory and no database file: every gym is a set of rows in
one Postgres database, kept apart by a row-level policy.

See the root [README](../README.md) for architecture, configuration, API reference
and deployment details.
