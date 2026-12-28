# Hivra Self-Host Stack & Open-Core Repository Split

**Status:** Approved design specification (2026-12-01)
**License:** Apache-2.0 for the open-source core (`ashneil12/hivra`)

## 1. Product Direction

Hivra is the open-source, self-hostable control plane for AI agent computers ("Coolify for AI agents").

The self-hosting bar has two concrete goals:

1. **Easier than hand-rolling with a coding agent:** Installing Hivra on a home server, VPS, or laptop must take one command, require only Docker, consume ~250–350 MB RAM, and finish operator onboarding in the browser in under 60 seconds.
2. **Natively drivable by coding agents:** When a developer asks Claude Code, Codex, Cursor, or another agent to set up a home server for AI agents, the agent can install Hivra via `self-host/install.sh --yes --json`, verify readiness at `GET /api/self-host/health`, and hand the operator a clean control plane for connecting Linux servers, Proxmox hosts, or Hetzner capacity.

## 2. Two-Repository Separation Boundary (Target Topology)

Today, the public repository carries both the functional agent-computer platform and Hivra's commercial SaaS website, billing, token documents, and managed fleet operations. Separating commercial assets from the open product eliminates release-hygiene overhead without creating diverging forks of the control plane.

### Public Repository: `ashneil12/hivra` (Apache-2.0)

Contains only the clean, standalone, self-hostable product:

- `dashboard/` core control plane (dashboard UI, API routes, Supabase/Postgres migrations, provisioner, and bootstrap scripts) with pluggable boundaries for:
  - **Auth:** `local` operator auth (default in self-host) vs hosted auth adapter
  - **Billing:** disabled (default in self-host) vs hosted billing adapter
  - **Storage:** local disk avatar storage (default in self-host) vs object storage adapter
  - **Capacity:** BYO Linux (`/enroll`), Hetzner Cloud, Proxmox VE, and `host-connector`
- `self-host/` — standalone Docker image (`Dockerfile`), lightweight Compose stack (`postgres:17-alpine` + `postgrest` + `caddy` + prebuilt `hivra` image), Postgres Supabase-compatibility bootstrap, one-line `install.sh`, and secret generator
- `dashboard/provisioner/` and `dashboard/bootstrap/server-enroll.sh` — auditable host/guest provisioning code
- `services/host-connector/` — outbound NAT-friendly connector for home/office servers
- `agent-overlay/` — agent runtime overlay and tests
- `skills/hivra-self-host/SKILL.md` — coding-agent skill for installing and operating self-hosted Hivra

### Private Repository: `hivra-cloud` (Closed Source)

Contains Hivra's commercial business and hosted-operations moat:

- **Marketing & editorial site (`hivra-web`):** standalone app serving `hivra.cloud` homepage, `/blog`, `/pricing`, `/compare`, `/features`, `/why-hivra`, `/about`, `/security`, `/changelog`, `/reserve`, `/token`, `/tokenomics`, `LITEPAPER.md`, `WHITEPAPER.md`, `TOKENOMICS.md`
- **Hosted SaaS adapters:** Clerk authentication, Stripe subscriptions & webhooks, Apple IAP, Hivra Cloud managed compute pool, Bankr wallet tooling, PostHog/Venice proxies
- **Managed fleet operations (`hivra-ops`):** `fleet-*.ts`, `canary-*.ts`, `ops:*` scripts, announcement broadcasts, and production cutover runbooks
<!-- instructions-drift:ignore-next-line: lists private hivra-cloud-only path -->
- **Desktop UX (`apps/macos/HivraMac`):** native macOS application (free download) connecting seamlessly to both Hivra Cloud and any local or self-hosted Hivra installation

### Zero-Downtime Cutover Sequence

Because `AGENTS.md` binds Vercel Git deployments (`canary` and `main`) to `ashneil12/hivra` today, the repository split happens in staged, reversible phases rather than breaking live deployments:

1. **Phase A (Implemented on this branch):** Ship the standalone `self-host/` Docker stack, browser first-run operator setup, local-disk avatar storage, `/api/self-host/health`, GHCR image workflow, and `skills/hivra-self-host/SKILL.md` inside the current repository with zero changes to hosted Vercel builds.
2. **Phase B (Marketing split):** Extract marketing/blog/token pages into private `hivra-web` and route `hivra.cloud` marketing paths to it while `app.hivra.cloud` serves the control plane.
3. **Phase C (Hosted adapter split):** Move `fleet-*` scripts, `HivraMac`, and hosted Clerk/Stripe/pool adapters into private `hivra-cloud` consuming the open `hivra` core as an upstream package/workspace dependency; switch Vercel Git integration to `hivra-cloud` after a canary rehearsal.
4. **Phase D (Public repo cleanup):** Remove commercial routes, hosted proxies, and obsolete single-repo hygiene scripts from `ashneil12/hivra` once `hivra-cloud` holds live traffic.

## 3. Self-Host Runtime Architecture

### Why Postgres 17 + PostgREST + Caddy Replaces Local Supabase CLI

Code inspection of `dashboard/src/lib/supabase.ts` confirms the control plane uses **only** server-side `supabaseAdmin` (zero browser anon-key client, zero Supabase Realtime subscriptions, zero Supabase Auth). The sole runtime Supabase Storage call was avatar upload (`dashboard/src/app/api/upload-avatar/route.ts`).

Replacing the local Supabase CLI stack with four lightweight containers cuts host requirements from **4 CPU / 8 GB RAM / 20 GB disk + Node 22 + local `next build`** down to **~250–350 MB RAM and ~20 seconds cold start**:

| Service | Image | Exposure | Purpose |
| --- | --- | --- | --- |
| `postgres` | `postgres:17-alpine` | Internal only | Runs `00-supabase-compat.sql` + all committed migrations |
| `postgrest` | `postgrest/postgrest:v12.2.8` | Internal only | Serves `/rest/v1/*` and RPCs for `supabaseAdmin` untouched |
| `hivra` | `ghcr.io/ashneil12/hivra:latest` | Internal `:3000` | Standalone Next.js control plane (`HIVRA_AUTH_MODE=local`) |
| `caddy` | `caddy:2-alpine` | `127.0.0.1:3000` (or `:80/:443` with `--domain`) | Routes internal `:8000/rest/v1/*` -> `postgrest:3000` and proxies UI/SSE/WS with automatic HTTPS when a domain is set |

### First-Run Browser Operator Setup

Fresh Docker installations boot with zero interactive CLI prompts:

1. `self-host/install.sh` (or `self-host/scripts/generate-secrets.mjs`) generates persistent cryptographic secrets (`POSTGRES_PASSWORD`, `POSTGREST_JWT_SECRET`, signed HS256 `SUPABASE_SERVICE_ROLE_KEY`, `HIVRA_LOCAL_JWT_SECRET`, `ENCRYPTION_KEY`, `CHAT_ENCRYPTION_KEY`, `API_SERVER_KEY`, `CRON_SECRET`, `LAUNCH_FINGERPRINT_KEY`) into `.env` (`0600`) without printing secret values.
2. On first visit to `/sign-in`, the client checks `GET /api/self-host/auth/setup`. When no operator credentials exist in env or Postgres, it displays a **Create your Hivra operator** form.
3. Submitting `POST /api/self-host/auth/setup` hashes the password with `scrypt` (minimum 12 characters), atomically claims the single `'hivra-local-operator'` row via `public.claim_self_host_operator(...)` (returning `409 Conflict` if already claimed), sets the signed `HttpOnly` `SameSite=Strict` session cookie, and opens `/dashboard`.
4. Existing CLI-initialized installations (`HIVRA_OPERATOR_PASSWORD_HASH` in env) take precedence and remain 100% compatible.

### Local Disk Avatar Storage

In `HIVRA_AUTH_MODE=local`, `POST /api/upload-avatar` validates file size, extension, MIME type, and magic bytes, writes the file to `HIVRA_LOCAL_AVATAR_DIR` (`/data/avatars` in Docker) under a UUID filename, and returns `/api/self-host/avatars/<uuid>.<ext>`. `GET /api/self-host/avatars/[filename]` requires an authenticated local operator session, validates the strict UUID filename regex, enforces directory containment, and serves the image with `X-Content-Type-Options: nosniff`.

### Self-Host Health Endpoint

`GET /api/self-host/health` is enabled only in `HIVRA_AUTH_MODE=local` (returns `404` in hosted mode). It checks database connectivity through PostgREST and reports `{ status, mode, db, setup: { needsSetup }, timestamp }` without calling Clerk or Stripe and without leaking secrets.

## 4. Next-Phase Self-Host Roadmap (Target)

1. **Zero-cloud Local Docker / gVisor Target:** Allow self-hosters to launch an isolated agent container directly on the host machine before adding Hetzner or Proxmox credentials.
2. **SSH-First BYO Bootstrap:** Eliminate the need for an inbound `--public-url` callback during Hetzner/Proxmox first-boot preparation by completing enrollment over the control plane's outbound SSH session.
3. **One-Line NAT Home-Server Enrollment:** Wire `services/host-connector/` into the self-host Infrastructure UI so home servers behind NAT enroll without port forwarding.

## 5. Current vs Target Status

- **Implemented in this branch:** `self-host/` Docker stack (`Dockerfile`, `docker-compose.yml`, `docker-compose.build.yml`, `docker-compose.https.yml`, `Caddyfile`, `00-supabase-compat.sql`, `run-migrations.sh`, `entrypoint.sh`, `generate-secrets.mjs`, `install.sh`), DB migration `20261201120000_self_host_operator_credentials.sql`, browser first-run setup API & UI, local-disk avatar storage, `/api/self-host/health`, GHCR image workflow, `skills/hivra-self-host/SKILL.md`, and unit/contract tests.
- **Not yet completed:** Live container E2E against a running Docker daemon (if Docker Desktop is not running during verification), published `ghcr.io/ashneil12/hivra:latest` image push (runs after merge to `main`), and Phases B–D of the two-repository split.
