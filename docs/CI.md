# CI (Gitea / Forgejo Actions)

Continuous integration runs on every push and pull request from
`.gitea/workflows/ci.yml`:

1. `npm ci`
2. `npm run audit:prod` — production dependency advisories (high+ fail the run)
3. `node scripts/check-dependency-overrides.mjs` — fails if the documented
   `overrides` pin stops applying, or if a vulnerable copy comes back
4. `npm run lint`
5. `npm run typecheck`
6. `npm test`
7. `npm run check:docs` — docs-vs-code drift (see below)
8. `npm run demo:build` — the Vite demo in `site/` must still build
9. `npm run build`

`check:docs` fails only on drift the documentation owns: a documented env var that
nothing reads, a documented npm script that does not exist, a broken relative link,
or a variable in `deploy/.env.production.example` missing from the README table.
Things a feature branch legitimately makes stale — an undocumented new module, test,
route or table — are reported as warnings and do not fail the build. Run
`npm run check:docs -- --strict` locally to see the full list as errors.

`demo:build` exists because the demo is a separate Vite build deployed to GitHub
Pages; without it a broken import in `site/` would only surface after the Pages
deploy failed.

**The pipeline needs no database.** The suite runs against `@electric-sql/pglite`,
an in-process Postgres, so there is no service container to provision and no
`DATABASE_URL` to set. The `build` step needs none either: every route is dynamic,
so `next build` never opens a connection. If a future change makes the build
connect, this is the step that will start failing.

**That also means CI never exercises the `pg` driver over TCP.** The unit suite
proves the SQL, the migrations and the row-level policy; it does not prove the
connection string, TLS, or pool behaviour against a real server. Nothing in this
repository currently does — see the "what is and is not verified" note in the
root README's Deployment section before treating a green build as a deployable
one.

## Prerequisite: an Actions runner

Gitea/Forgejo Actions does **not** run jobs by itself — it needs a registered
runner. Install `act_runner` on the host (or a separate machine) and register it
with your instance:

```bash
# On the runner host
docker run --detach \
  --name gitea-runner \
  --restart always \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v $(pwd)/runner-data:/data \
  gitea/act_runner:latest

# Register it against your instance (get the token from
# Site Administration -> Actions -> Runners)
docker exec -it gitea-runner act_runner register \
  --instance https://your-gitea-host \
  --token <REGISTRATION_TOKEN> \
  --labels ubuntu-latest:docker://node:26-bookworm
```

The workflow uses the `ubuntu-latest` label, mapped above to a Node 26 image so
`actions/setup-node` has a compatible base.

## Forgejo note

Forgejo (>= 1.21) also reads `.forgejo/workflows/`. If you run Forgejo rather
than Gitea, you can either keep the `.gitea/` path (still supported) or move the
file to `.forgejo/workflows/ci.yml`.

## Running the same checks locally

```bash
npm run audit:prod \
  && node scripts/check-dependency-overrides.mjs \
  && npm run lint \
  && npm run typecheck \
  && npm test \
  && npm run check:docs \
  && npm run demo:build \
  && npm run build
```

Optional: add a pre-push hook (`.git/hooks/pre-push`) running the same command
so failures are caught before they reach CI.

`format:check` is **not** part of CI yet: the repository predates the Prettier
config and a large part of `src/` is not formatted, so the gate would be red on
day one. Run `npm run format` once to normalise the tree, then add
`npm run format:check` to the workflow.

`README.md` and the Markdown under `docs/` are exempt from that gate entirely:
`.prettierignore` lists `*.md`, so prose is wrapped by hand to the 80-ish column
the rest of the docs use. `npx prettier --check README.md docs/` therefore reports
only the non-Markdown files under `docs/` (currently the standalone
`docs/theme-proposals.html`), not the documentation itself.
