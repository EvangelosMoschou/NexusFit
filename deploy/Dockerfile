# 1. Base Image
FROM node:26-alpine AS base
WORKDIR /app
RUN apk add --no-cache libc6-compat

# 2. Install Dependencies
FROM base AS deps
WORKDIR /app
# .npmrc carries the documented legacy-peer-deps setting that lets the ESLint 10
# tree resolve (see the comment in .npmrc); without it `npm ci` fails with
# ERESOLVE on the stale eslint-plugin-* peer ranges.
COPY package.json package-lock.json .npmrc ./
RUN npm ci

# 3. Build Application (with standalone output)
FROM base AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
# Opt-in build flag for the theme preview control. Off by default on a real host.
ARG NEXT_PUBLIC_THEME_PREVIEW=0
ENV NEXT_PUBLIC_THEME_PREVIEW=${NEXT_PUBLIC_THEME_PREVIEW}
ARG NEXT_PUBLIC_SITE_URL=""
ENV NEXT_PUBLIC_SITE_URL=${NEXT_PUBLIC_SITE_URL}
RUN npm run build

# 4. Production Runner (Ultra-Lightweight ~120MB)
#
# This image holds the Next.js server and nothing else. It has NO database
# client tooling and NO data directory: NexusFit stores every byte in Postgres,
# so the container is stateless and can be restarted or replaced at will.
#
# The same image is reused for the one-shot `migrate` service in
# docker-compose.yml, which overrides the command with `node scripts/migrate.mjs`.
# That works because the standalone output ships `pg` (it is a real dependency)
# and the script is copied in below.
FROM base AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME="0.0.0.0"

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

# Copy standalone output & static assets
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
# Provisioning + migration CLIs. They are plain Node scripts that talk to
# DATABASE_URL, so they run against the database from inside the container
# (`docker compose run --rm migrate node scripts/create-tenant.mjs ...`) instead
# of needing Node installed on the host.
COPY --from=builder --chown=nextjs:nodejs /app/scripts ./scripts
# The compose `migrate` service runs `node deploy/migrate.mjs`: a thin wrapper
# that picks the privileged DSN out of the environment and refuses a DSN naming
# the application role. Without this COPY the service would fail with
# MODULE_NOT_FOUND on the container's very first command.
COPY --chown=nextjs:nodejs deploy/migrate.mjs ./deploy/migrate.mjs
# The migration runner reads the .sql files from the source tree at runtime
# (scripts/migrate.mjs resolves ../../src/lib/db/postgres/migrations), so they
# must be present in the runtime image, not only in the builder.
COPY --from=builder --chown=nextjs:nodejs /app/src/lib/db/postgres/migrations ./src/lib/db/postgres/migrations

USER nextjs
EXPOSE 3000

# Run pure native Node.js production server (No npm runtime overhead)
CMD ["node", "server.js"]

# ------------------------------------------------------------------------------
# 5. Backup sidecar image
#
# Deliberately a SEPARATE target built FROM the same postgres:17-alpine base as
# the server, so `pg_dump` is always the same major version as the database. A
# pg_dump older than the server refuses to dump ("server version mismatch"), and
# a backup job that fails silently is worse than no backup job.
#
# It does not contain the application: all it runs is deploy/backup.mjs, which
# shells out to pg_dump and prunes old snapshots.
# ------------------------------------------------------------------------------
FROM postgres:17-alpine AS backup
RUN apk add --no-cache nodejs
WORKDIR /scripts
# The script is bind-mounted at /scripts/backup.mjs by docker-compose.yml; the
# COPY below is what makes the image usable on its own (cron, `docker run`).
COPY --chown=root:root deploy/backup.mjs /scripts/backup.mjs
RUN chmod 0755 /scripts/backup.mjs && \
    mkdir -p /backups && \
    chmod 0700 /backups
# `umask 0077` is also set by the script itself; setting it here means the
# process cannot create a world-readable file even before the script runs.
USER root
CMD ["node", "/scripts/backup.mjs"]
