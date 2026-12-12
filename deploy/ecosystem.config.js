// PM2 process definition for the bare-metal (non-Docker) path.
//
//   pm2 start deploy/ecosystem.config.js
//
// THE DATABASE DSN COMES FROM THE ENVIRONMENT, NOT FROM THIS FILE.
//
// This file is committed, so it must never carry a connection string — and the
// app's DSN is a secret-bearing URL. Set `DATABASE_URL` in the shell unit, in
// `/etc/environment`, or in an `ecosystem.local.js` that is gitignored, before
// starting PM2. It must be the `nexusfit_app` role: NOSUPERUSER, DML only.
// Connecting as a superuser bypasses Row Level Security and every gym would see
// every other gym's rows. Migrations are NOT run here either — they need the
// privileged role and a single writer, so run `npm run db:migrate` before
// `pm2 start` (see deploy/start.sh, which does it in the right order).
//
// `env` below is a deliberate allowlist, not a full environment: PM2 merges it
// over the parent process environment, so anything already exported (including
// DATABASE_URL) is inherited. Only the values that must be fixed for a process
// manager are pinned.

module.exports = {
  apps: [
    {
      name: "nexusfit-site",
      script: "node_modules/next/dist/bin/next",
      args: "start -p 3000",

      // `instances: "max"` was originally a SQLite-constrained guess: every
      // process wrote to the same database FILE, so more than one was only made
      // safe by `busy_timeout`, and multi-process boot was a real DDL race (see
      // src/lib/tenants.ts history). With Postgres the file constraint is gone —
      // so this is finally meaningful. Two caveats, both real:
      //
      //  1. THE RATE LIMITER IS STILL PER-PROCESS. src/lib/rateLimit.ts holds its
      //     counters in process memory. With N workers, a limit documented as
      //     "20/min per IP" is effectively 20×N/min, and state is not shared.
      //     That is a security-relevant difference, not a performance detail.
      //     Fix it before raising N for capacity reasons (a shared store: Redis,
      //     or a Postgres-backed counter).
      //
      //  2. EACH WORKER OPENS ITS OWN POOL. connections = instances ×
      //     DATABASE_POOL_MAX (default 10). Postgres allows 100 by default. On an
      //     8-core box that is 80 connections with the defaults — fine, but it
      //     must be checked before scaling, leaving room for pg_dump and the
      //     migration client. Set DATABASE_POOL_MAX explicitly when raising N.
      //
      // So: scaling out is a capacity decision with a known correctness cost, not
      // a free win. Raise it deliberately.
      instances: "max",
      exec_mode: "cluster",
      watch: false,

      // Restart policy. The defaults are aggressive enough to mask a crash loop;
      // these make a failing boot visible in `pm2 status` instead of retrying
      // forever at full speed.
      max_restarts: 10,
      min_uptime: "20s",
      restart_delay: 2000,
      // Give in-flight requests time to finish on `pm2 reload`.
      kill_timeout: 10000,

      env: {
        NODE_ENV: "production",
        PORT: 3000,
        // Ceiling per worker; see the tail-safety note above. Postgres default
        // max_connections is 100.
        DATABASE_POOL_MAX: 10,
      },
    },
  ],
};
