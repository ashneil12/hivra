# syntax=docker/dockerfile:1.7

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS deps
WORKDIR /app/dashboard
COPY dashboard/package.json dashboard/package-lock.json ./
COPY dashboard/scripts/patch-ssh2-pq-kex.cjs ./scripts/patch-ssh2-pq-kex.cjs
RUN npm ci

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder
WORKDIR /app
COPY --from=deps /app/dashboard/node_modules ./dashboard/node_modules
COPY dashboard ./dashboard
WORKDIR /app/dashboard
ENV HIVRA_AUTH_MODE=local \
    HIVRA_STANDALONE_BUILD=1 \
    NEXT_PUBLIC_HIVRA_AGENTS=1 \
    NEXT_TELEMETRY_DISABLED=1 \
    NODE_OPTIONS="--max-old-space-size=4096"
RUN npm run build -- --webpack && ls -la .next/standalone

FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS runner
RUN apk add --no-cache bash curl openssh-client postgresql17-client \
 && addgroup -S hivra \
 && adduser -S -G hivra hivra \
 && mkdir -p /data/avatars /app/dashboard /app/self-host/postgres /app/self-host/scripts \
 && chown -R hivra:hivra /data /app

WORKDIR /app/dashboard
ENV NODE_ENV=production \
    HIVRA_AUTH_MODE=local \
    NEXT_PUBLIC_HIVRA_AGENTS=1 \
    HIVRA_LOCAL_AVATAR_DIR=/data/avatars \
    HOSTNAME=0.0.0.0 \
    PORT=3000

COPY --from=builder --chown=hivra:hivra /app/dashboard/.next/standalone ./
COPY --from=builder --chown=hivra:hivra /app/dashboard/.next/static ./.next/static
COPY --from=builder --chown=hivra:hivra /app/dashboard/public ./public
COPY --from=builder --chown=hivra:hivra /app/dashboard/provisioner ./provisioner
COPY --from=builder --chown=hivra:hivra /app/dashboard/bootstrap ./bootstrap
COPY --from=builder --chown=hivra:hivra /app/dashboard/supabase/migrations ./supabase/migrations
COPY --chown=hivra:hivra self-host/postgres/00-supabase-compat.sql /app/self-host/postgres/00-supabase-compat.sql
COPY --chown=hivra:hivra self-host/scripts/run-migrations.sh /app/self-host/scripts/run-migrations.sh
COPY --chown=hivra:hivra self-host/scripts/entrypoint.sh /app/self-host/scripts/entrypoint.sh
COPY --chown=hivra:hivra self-host/scripts/setup-code.mjs /app/self-host/scripts/setup-code.mjs
COPY --chown=hivra:hivra self-host/scripts/panel-update-worker.mjs /app/self-host/scripts/panel-update-worker.mjs

RUN chmod 755 /app/self-host/scripts/run-migrations.sh /app/self-host/scripts/entrypoint.sh /app/self-host/scripts/setup-code.mjs /app/self-host/scripts/panel-update-worker.mjs

USER hivra
EXPOSE 3000

HEALTHCHECK --interval=15s --timeout=5s --start-period=45s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/api/self-host/health >/dev/null || exit 1

ENTRYPOINT ["/app/self-host/scripts/entrypoint.sh"]
