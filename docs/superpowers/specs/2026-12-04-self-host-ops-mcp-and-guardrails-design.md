# Hivra Self-Host Operations, MCP Distribution, Diagnostics & Security Guardrails

**Status:** Proposed design specification (2026-12-04)  
**License & Provenance:** Apache-2.0 clean-room design for `ashneil12/hivra`. Where industry patterns were studied from AGPL-3.0 control panels (such as `serveroshq/panel`), zero code is copied or derived; every contract, module, migration, and script below is specified natively for Hivra's TypeScript, Next.js, Postgres/PostgREST, Docker, and `@hivra/cli` stack.  
**Companion Execution Document:** [2026-12-04-self-host-ops-mcp-and-guardrails-execution.md](./2026-12-04-self-host-ops-mcp-and-guardrails-execution.md)  
**Related Specifications:**
- [docs/STATUS.md](../../STATUS.md) (single source of truth for current availability)
- [2026-12-01-self-host-and-repo-split-design.md](./2026-12-01-self-host-and-repo-split-design.md)
- [2026-08-24-hivra-agent-computers-design.md](./2026-08-24-hivra-agent-computers-design.md)

---

## 0. Product Goals, Scope & Explicit Non-Goals

### Goals
Hivra is the open-source, self-hostable control plane for AI agent computers. Hivra already leads on isolated KVM and gVisor agent computers, sleep/hibernate and wake, the 1,003-entry certified catalog, native desktop clients, spare-laptop Host Mode, Fleet OS (Mutagen project sync, pooled model gateway, zero-disk secrets), shared cloud memory, and Buzz.

This specification closes five concrete operational and architectural gaps:
1. **Self-Host Day-1 Security & Day-2 Lifecycle (Workstream A):** Close the public first-visitor credential-claim gap with a one-time terminal setup code, add zero-domain HTTPS, Cloudflare Tunnel, rootless `--check` preflight, and a Day-2 `hivra-panel` CLI supporting backups, restores, domain moves, and lock-guarded in-UI self-updates without exposing `/var/run/docker.sock` to the web container.
2. **Agent-Native MCP Distribution (Workstream B):** Add an accountless **Install MCP** server so developers can ask Claude Code, Cursor, or Codex to install or connect Hivra with live preflight checks, plus a **Remote Control-Plane Streamable HTTP MCP** server with OAuth 2.1 discovery and dynamic client registration.
3. **Redacted Diagnostic Support Bundles (Workstream C):** Ship one-click self-host and CLI (`hivra doctor --bundle`) diagnostic ZIP exports with layered secret redaction.
4. **Security, Audit & Reliability Guardrails (Workstream D):** Add a CI-enforced write-route audit coverage ratchet, a 15-minute step-up Console Lock for sensitive interactive actions, transactional outbox dispatch for host commands, a host security posture scorecard (A–F), recurrence-aware triage dismissal, and a local full-systemd fake-VPS test container.
5. **Provider Unification & Open-Core Extension Slots (Workstream E):** Unify cloud/hypervisor provider HTTP/capability contracts (adding Proxmox REST API-token + QEMU Guest Agent support alongside SSH) and introduce typed extension/entitlement slots to minimize fork drift between open-source `ashneil12/hivra` and downstream hosted deployments.

### Explicit Non-Goals
To preserve Hivra's focus on AI agent computers and avoid diluting into a generic web-hosting PaaS, this specification explicitly **excludes**:
- Generic Git push-to-deploy web app pipelines, PR preview environments, or Docker Hub registry hosting.
- Sentry release hooks, public uptime status pages, or third-party panel migration importers (e.g., Dokploy/Coolify importers).
- Visual workflow DAG builders (n8n-style node editors).
- Opt-out phone-home install telemetry. Any future telemetry in self-host remains strictly off by default.

---

## 1. Workstream A — Self-Host First-Run Security & Day-2 Operations

### A1. One-Time Terminal Setup Code (`SetupCode`)

#### Problem Statement
In `dashboard/src/app/api/self-host/auth/setup/route.ts`, `POST /api/self-host/auth/setup` currently checks `isSameOriginRequest`, IP rate limit, and `existing.source !== "unconfigured"`. On a public `--domain` deployment, any unauthenticated visitor who reaches the URL before the operator can claim the single local operator account.

#### Design
Create `dashboard/src/lib/self-host/setup-code.ts`:
- **Format:** 12 characters drawn uniformly using `crypto.randomInt` (no modulo bias) from Crockford-safe alphabet `ABCDEFGHJKMNPQRSTUVWXYZ23456789` (omitting `0/O/1/I/L`), formatted for display as `XXXX-XXXX-XXXX`. Normalization strips non-alphanumeric characters and uppercases input.
- **Storage:** Atomic write (`tmp` file + `chmod 0600` + `rename`) at `${HIVRA_DATA_DIR:-/data}/install/setup-code.json` (parent dir `0700`):
  ```json
  {
    "hash": "scrypt$...",
    "encryptedCode": "<aes-256-gcm-ciphertext>",
    "createdAt": "2026-12-04T00:00:00.000Z"
  }
  ```
  - `hash` uses Hivra's existing `hashLocalOperatorPassword` / `verifyLocalOperatorPassword` scrypt helper (`dashboard/src/lib/self-host/password.ts`).
  - `encryptedCode` uses AES-256-GCM keyed via HKDF-SHA256 from `ENCRYPTION_KEY`, allowing `hivra-panel setup-code` to reprint the code if the terminal scrolled away while never storing plaintext on disk.
- **Enforcement Policy (`isSetupCodeRequired()`):**
  - Always `false` when `HIVRA_AUTH_MODE !== "local"` or when `HIVRA_OPERATOR_PASSWORD_HASH` is pre-set in env.
  - Defaults to `true` when `HIVRA_SETUP_CODE_REQUIRED` is `"1"` OR when `NEXT_PUBLIC_APP_URL` is non-loopback (`not 127.0.0.1 / localhost / [::1]`).
  - May be explicitly set `HIVRA_SETUP_CODE_REQUIRED=0` only for local loopback automation (`install.sh --local --yes`).
- **API Contract (`dashboard/src/app/api/self-host/auth/setup/route.ts`):**
  - `GET /api/self-host/auth/setup` returns `{ needsSetup, source, setupCodeRequired }` (never returns the code or hash).
  - `POST /api/self-host/auth/setup`:
    - Rate-limited per IP (`5` failed attempts per `10` minutes, keyed separately as `local-setup-code:<ip>`).
    - When `setupCodeRequired` is `true`, requires `body.setupCode` and verifies against `setup-code.json` in constant time. Returns `403` with a plain error (`"Invalid setup code. Run 'hivra-panel setup-code' on your server."`) on mismatch.
    - On successful `claimLocalOperatorCredentials(...)`, atomically deletes `setup-code.json` (`rmSync(..., { force: true })`).
- **Boot & CLI Integration:**
  - `self-host/scripts/entrypoint.sh` invokes a tiny Node helper (`node /app/self-host/scripts/setup-code.mjs ensure`) before `exec node server.js` when local auth is unconfigured.
  - `self-host/install.sh` prints the formatted setup code at the end of installation (or includes `"setupCode": "XXXX-XXXX-XXXX"` when `--json` is passed).
  - `hivra-panel setup-code` runs `docker compose exec -T hivra node /app/self-host/scripts/setup-code.mjs show` (prints `"Setup is already complete."` once deleted).
- **UI Integration:**
  - The self-host first-run setup form checks `setupCodeRequired` from `GET /api/self-host/auth/setup` and renders a required **Setup code** field (`XXXX-XXXX-XXXX`) with helper copy: `Run hivra-panel setup-code on your server.`

### A2. Zero-Domain HTTPS, Cloudflare Tunnel, `--check` Preflight & `--local` Mode

Extend `self-host/install.sh`, `self-host/Caddyfile`, and compose overlays:
- **`--check` (read-only, rootless preflight probe):**
  - Changes nothing on disk and needs no root privileges.
  - Emits deterministic `key=value` lines to stdout (or JSON with `--json`):
    - `os`, `arch`, `distro`, `cpus`, `memory_mb`, `disk_free_mb`
    - `docker` (`yes|no`), `docker_compose` (`yes|no`)
    - `port_80_owner`, `port_443_owner`, `port_3000_owner` (via `ss -ltnpH` or `lsof -nP -iTCP:<port> -sTCP:LISTEN`)
    - `public_ipv4` (optional best-effort lookup only when not `--local`), `installed` (`yes|no`), `install_dir`
  - Serves both human operators and the Accountless Install MCP (`check_server_report`).
- **Zero-Domain Auto-HTTPS (`--auto-https`):**
  - When installing on a public server without `--domain` (interactive Enter or `--auto-https`), detect the server's public IPv4, derive `<a-b-c-d>.sslip.io` (hyphens replacing dots), write `HIVRA_CADDY_ADDRESS=<a-b-c-d>.sslip.io`, `NEXT_PUBLIC_APP_URL=https://<a-b-c-d>.sslip.io`, `NEXT_PUBLIC_SITE_URL=https://<a-b-c-d>.sslip.io`, and include `docker-compose.https.yml` so Caddy obtains a Let's Encrypt certificate automatically.
  - Operators can move to their own domain later in one command: `hivra-panel domain panel.example.com`.
- **Cloudflare Tunnel Overlay (`--tunnel-token <token>`):**
  - Writes `CLOUDFLARE_TUNNEL_TOKEN` into `.env` (mode `0600`) and generates/enables `self-host/docker-compose.tunnel.yml`:
    - Adds `cloudflared` (`cloudflare/cloudflared:latest`, `command: tunnel --no-autoupdate run`) on `hivra_net`, forwarding tunnel traffic to `http://caddy:80`.
    - Keeps host ports `80` and `443` closed.
    - Sets `HIVRA_CADDY_ADDRESS=:80` while `NEXT_PUBLIC_APP_URL` / `NEXT_PUBLIC_SITE_URL` use the public `https://<domain>` terminated by Cloudflare.
- **Local Preview Mode (`--local`):**
  - Defaults `HIVRA_DIR=$HOME/.hivra`, binds `127.0.0.1:${HIVRA_PORT:-3000}`, needs no root, and works on macOS (Docker Desktop/OrbStack) and Linux.

### A3. Day-2 `hivra-panel` CLI & Lock-Guarded In-UI Self-Updates

#### Wrapper CLI (`self-host/hivra-panel`)
Installed by `self-host/install.sh` to `/usr/local/bin/hivra-panel` (or `$HOME/.local/bin/hivra-panel` when non-root). Operates on `HIVRA_DIR` (default `/opt/hivra` for root installs, `$HOME/.hivra` for user installs):

| Command | Behavior |
| --- | --- |
| `hivra-panel status` | `docker compose ps` + health summary |
| `hivra-panel logs [service]` | `docker compose logs -f --tail=200 [service]` |
| `hivra-panel setup-code` | Prints pending setup code from running `hivra` container |
| `hivra-panel backup [--quiet]` | Creates `<dir>/backups/<YYYYMMDD-HHMMSS>/` (`0700`): `database.dump` (`pg_dump --format=custom`), `data.tar.gz` (`/data`), and `env` (`.env`, `0600`); prunes beyond `HIVRA_BACKUP_KEEP` (default `14`) |
| `hivra-panel restore <stamp\|path>` | Interactive confirmation (`Type restore to continue`), stops `hivra` and `postgrest`, runs `pg_restore --clean --if-exists --no-owner`, unpacks `data.tar.gz`, restarts stack, polls `/api/self-host/health` |
| `hivra-panel upgrade [version]` | Runs `backup --quiet`, updates `HIVRA_IMAGE` tag if version specified, runs `docker compose pull`, extracts matching `docker-compose.yml` and `hivra-panel` from the new image, runs `docker compose up -d --remove-orphans`, waits for `/api/self-host/health` |
| `hivra-panel domain <fqdn>` | Validates FQDN & DNS resolution (`getent ahosts`), updates `.env` (`HIVRA_CADDY_ADDRESS`, `NEXT_PUBLIC_APP_URL`, `NEXT_PUBLIC_SITE_URL`), restarts stack, waits for health |
| `hivra-panel nightly` | Runs `schedule` sync + `backup --quiet` |
| `hivra-panel updater` | `flock`-guarded cron worker claiming any in-UI update request and executing `upgrade` |
| `hivra-panel schedule` | Writes `/etc/cron.d/hivra-panel` from saved backup schedule + `* * * * *` updater entry |
| `hivra-panel restart \| stop \| start` | Compose lifecycle wrappers |

#### In-UI Self-Updates Without `docker.sock`
The `hivra` web container **never** mounts `/var/run/docker.sock`. Instead:
1. **Migration (`public.self_host_panel_updates`):**
   - Columns: `id uuid primary key default gen_random_uuid()`, `from_version text not null`, `target_version text not null`, `status text not null check (status in ('requested','running','succeeded','failed'))`, `requested_at timestamptz not null default now()`, `started_at timestamptz`, `finished_at timestamptz`, `error_message text`.
   - RLS enabled; `revoke all from anon, authenticated; grant all to service_role;`.
   - Extend `public.self_host_operator_settings` with `backup_schedule jsonb not null default '{"frequency":"daily","time":"03:17","weekday":null,"keep":14}'::jsonb`.
2. **API Routes (self-host local-auth operator only):**
   - `GET /api/self-host/updates` — current version, latest known GitHub release (cached), active/recent update rows, whether host `updater` cron has checked in within the last 5 minutes.
   - `POST /api/self-host/updates` — validates no update is currently `requested`/`running` (expiring stale `running` rows > 30 min), inserts a `requested` row.
   - `GET /api/self-host/backups/schedule` and `PUT /api/self-host/backups/schedule` — reads/updates `{ frequency: "daily" | "weekly", time: "HH:MM", weekday: 0..6 | null, keep: 1..365 }`.
3. **Host Cron Execution:**
   - Every minute, `hivra-panel updater` acquires `flock -n` on `$HIVRA_DIR/.updater.lock`, invokes a small container CLI script (`node /app/self-host/scripts/panel-update-worker.mjs claim`) that atomically transitions one `requested` row to `running` and prints `<id> <target_version>`.
   - Runs `hivra-panel upgrade <target_version>`.
   - On success, calls `panel-update-worker.mjs finish <id> succeeded`. On failure, restores previous `HIVRA_IMAGE` in `.env` if the new image never pulled/booted, and calls `panel-update-worker.mjs finish <id> failed "<reason>"`.

---

## 2. Workstream B — Accountless Install MCP & Remote Control-Plane Streamable HTTP MCP

### B1. Accountless Install MCP (`POST /api/mcp/install` and `/mcp` alias)

#### Purpose
Enable any MCP-capable coding agent (Claude Code, Cursor, Codex, Antigravity) to install self-hosted Hivra or connect a user's Linux/Proxmox/spare-laptop host with **zero account creation** and **zero secrets sent through the chat**:
```sh
claude mcp add --transport http hivra https://hivra.cloud/mcp
```

#### Protocol & Security Model
- Streamable HTTP JSON-RPC 2.0 (`POST` for requests/batches, `GET`/`DELETE`/`OPTIONS` with CORS headers), supporting MCP protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`.
- Strictly **read-only / advisory**: the server never executes commands on the user's machine and instructs the client model in `initialize.instructions` to:
  1. Never request, accept, or forward passwords, private keys, or API tokens.
  2. Always display mutating install commands and wait for explicit user approval before running them locally or over the user's own SSH.
  3. Run read-only `--check` probes first and pass the report back for structured diagnosis.

#### Tool Surface (`dashboard/src/lib/mcp/install-mcp.ts`)
| Tool | Annotations | Behavior |
| --- | --- | --- |
| `get_latest_release` | `readOnlyHint: true` | Returns cached latest Hivra self-host release tag, image reference, and release notes URL. |
| `plan_install` | `readOnlyHint: true` | Accepts partial answers (`target`, `ssh`, `domain`, `autoHttps`, `tunnel`, `dir`, `port`). Targets: `self_host_vps`, `self_host_local`, `connect_ubuntu_host`, `connect_proxmox_host`, `enable_spare_laptop_host`. Returns `{ ready: false, questions: [...] }` until complete, then `{ ready: true, steps: [...] }` mixing exact `run` shell commands and `tool` verification calls. |
| `check_server_report` | `readOnlyHint: true` | Parses `install.sh --check` `key=value` output and returns `{ status: "ok"|"warn"|"fail", canInstall, lines: [...] }` covering OS, arch (`amd64`/`arm64`), CPU/RAM/disk floors, Docker availability, and port `80`/`443`/`3000` conflicts. |
| `check_domain_and_ports` | `readOnlyHint: true`, `openWorldHint: true` | Rate-limited `20/min/IP`. Resolves A/AAAA records for `domain`, validates every resolved IP against an SSRF deny-list (rejecting loopback, RFC1918, link-local, CGNAT, multicast, ULA, and cloud metadata ranges), and dials the **pinned resolved IP** directly on ports `80` and `443` only (3s timeout). |
| `check_panel_health` | `readOnlyHint: true`, `openWorldHint: true` | Rate-limited `20/min/IP`. Performs an SSRF-pinned HTTPS `GET https://<domain>/api/self-host/health` (no redirects to private IPs) and reports whether the panel is up and whether first-run setup is still pending. |

### B2. Remote Control-Plane Streamable HTTP MCP (`POST/GET/DELETE /api/mcp/hub`) + OAuth 2.1

#### Purpose
Hivra currently exposes 27 control-plane tools locally over stdio via `@hivra/cli` (`services/hivra-cli/src/mcp-server.mjs`) and a shared-memory-only HTTP MCP at `dashboard/src/app/api/agent-network/brain/mcp/route.ts`. Adding a remote Streamable HTTP MCP endpoint lets web and desktop AI clients connect directly to a user's Hivra Hub (hosted or self-hosted) with OAuth 2.1 and no local CLI install.

#### Discovery & OAuth 2.1 Endpoints
- `GET /.well-known/oauth-protected-resource` (RFC 9728): points clients to the authorization server and supported scopes.
- `GET /.well-known/oauth-authorization-server` (RFC 8414): advertises `authorization_endpoint`, `token_endpoint`, `registration_endpoint`, `revocation_endpoint`, `code_challenge_methods_supported: ["S256"]`, and `scopes_supported`.
- `GET /.well-known/mcp/server-card.json`: public, CORS `*`, `Cache-Control: public, max-age=3600`, listing remote Streamable HTTP URL, supported protocol versions, OAuth2 auth metadata, and tool definitions.
- `POST /api/oauth/register` (RFC 7591): dynamic client registration, throttled `20/min/IP`, validating `redirect_uris` (strictly `https://` or loopback `http://127.0.0.1` / `http://localhost`).
- `GET/POST /dashboard/oauth/authorize`: authenticated consent screen displaying the requesting client name and 3 plain-language scope tiers.
- `POST /api/oauth/token` & `POST /api/oauth/revoke`: exchanges PKCE S256 authorization code for a scoped `hvu_...` bearer token stored in existing `cli_hub_tokens` (`dashboard/src/lib/infrastructure/cli-auth.ts`) and revokes tokens immediately.
  - **Compliance Note:** Because `/api/oauth/token` contains the path segment `token`, it **must** be classified under `NOT_A_NEW_TOKEN_ACTION` in `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts` (OAuth bearer token exchange, not a crypto/billing token).

#### Scope Model & Shared Tool Registry
Map OAuth scopes directly onto `DEFAULT_CLI_SCOPES` in `dashboard/src/lib/infrastructure/cli-auth.ts`:
- `hub:read` → `hosts:read`, `computers:read`, `fleet:read`
- `hub:write` → `hub:read` + `hosts:write`, `hosts:files`, `hosts:jobs`, `computers:launch`, `computers:manage`, `fleet:write`, `models:use`
- `hub:exec` → `hub:write` + `computers:exec`, `secrets:write` (requires step-up verification at OAuth consent time)

Create a single declarative tool registry (`dashboard/src/lib/mcp/hub-tools.ts`) with a parity test against `services/hivra-cli/src/mcp-server.mjs`. Every tool call passes through:
1. Bearer token verification + required scope check (`hasCliScope`).
2. Secret-argument scrubbing before audit logging (keys matching `password|secret|token|key|env|authorization|headers|credential`).
3. Content-free audit entry recording `{ actorUserId, tokenId, tool, decision, payloadSha256, durationMs }` (matching `dashboard/src/lib/agent-network/brain-mcp.ts`).

#### Database Migration (`mcp_oauth_clients` & `mcp_oauth_codes`)
- `public.mcp_oauth_clients`: `client_id text primary key`, `client_name text not null`, `redirect_uris jsonb not null`, `created_ip_hash text`, `created_at timestamptz not null default now()`.
- `public.mcp_oauth_codes`: `code_hash text primary key`, `client_id text not null references public.mcp_oauth_clients(client_id) on delete cascade`, `user_id text not null`, `redirect_uri text not null`, `code_challenge text not null`, `scopes text[] not null`, `expires_at timestamptz not null`, `consumed_at timestamptz`, `issued_token_id uuid`.
- RLS enabled on both tables; `revoke all from anon, authenticated; grant all to service_role;`.

---

## 3. Workstream C — Redacted Diagnostic Support Bundle

### Layered `SecretRedactor`
Implement a dependency-free redactor in `dashboard/src/lib/support-bundle/redactor.ts` (and mirror/share with `services/hivra-cli/src/redactor.mjs`):
1. **Known runtime secrets (longest-first literal pass):** Collect every env var whose name matches `/key|secret|token|passw|dsn|private|salt|credential/i` and whose value length is `>= 6`, sort descending by length, and replace exact occurrences with `[redacted]`.
2. **Sensitive object key masking:** Recursively replace non-boolean values for keys matching `/key|secret|token|passw|pass|pwd|dsn|auth|cookie|credential|private|signature|salt|bearer|session_?id|_session/i`.
3. **Free-text pattern scrubbing (applied across the whole text block so multi-line secrets are caught):**
   - PEM private key blocks (`-----BEGIN ... PRIVATE KEY-----` through `-----END ... PRIVATE KEY-----` or EOF/next log timestamp).
   - Bare base64 lines of `>= 60` characters (catches truncated PEM bodies).
   - URL/DSN credentials (`scheme://user:pass@host` → `scheme://[redacted]@host`).
   - `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`, and `Bearer <token>` headers.
   - Prefixed Hivra/third-party tokens (`hvu_`, `hvd_`, `hvx_`, `sk-`, `ghp_`, `gho_`, `github_pat_`, `glpat-`).

### Web & CLI Bundle Outputs
- **Self-Host Web Endpoint (`GET /api/self-host/support-bundle`):**
  - Requires authenticated local operator session (`HIVRA_AUTH_MODE=local`).
  - Streams a `.zip` (`Content-Disposition: attachment; filename="hivra-support-YYYYMMDD-HHMMSS.zip"`, `Cache-Control: no-store`) containing:
    - `summary.json`: app version, Node version, OS/kernel, auth mode, enabled feature flags (booleans only), sanitized env keys present (names only, never values).
    - `health.json`: Postgres latency, PostgREST reachability, disk free on `/data`, last updater heartbeat.
    - `migrations.json`: applied migration versions vs expected manifest count.
    - `logs-tail.txt`: up to last `500` lines read from at most the final `1 MB` of log output, redacted as a single string.
- **CLI Flag (`hivra doctor --bundle [output.zip]`):**
  - Extends `services/hivra-cli/src/doctor.mjs` and `services/hivra-cli/src/cli.mjs` to bundle redacted doctor check results, local runtime/GPU/Tailnet/Mutagen diagnostics, and the redacted tail of local Host Mode daemon logs into a single `.zip`.

---

## 4. Workstream D — Security, Audit & Reliability Guardrails

### D1. CI Write-Route Audit Coverage Ratchet
Add `dashboard/scripts/check-audit-coverage.cjs` (wired into CI alongside `dashboard/scripts/check-test-wiring.cjs`):
- Scans all `route.ts` files under high-risk namespaces: `dashboard/src/app/api/{self-host,cli,infrastructure,hivra/agents,vault,mcp}/`.
- Detects exported mutating HTTP handlers (`POST`, `PUT`, `PATCH`, `DELETE`).
- Requires each file with mutating handlers to export `AUDIT_POLICY`:
  ```ts
  export const AUDIT_POLICY = { audited: true, event: "self_host.setup_completed" } as const;
  // or
  export const AUDIT_POLICY = { audited: false, reason: "Read-only JSON-RPC preflight check with no state mutation." } as const;
  ```
- Fails CI if:
  - Any in-scope mutating route lacks `AUDIT_POLICY`.
  - Any `audited: false` entry has a reason shorter than 16 characters.
  - The total count of `audited: false` routes exceeds a hard ratcheted ceiling committed in `check-audit-coverage.cjs` (lowered whenever exemptions are eliminated).
- Provides a Jest helper `assertAuditedRouteRecorded(...)` so feature tests fail if an `audited: true` route returns 2xx without recording an activity event or calling `markAuditNoOp()`.

### D2. 15-Minute Step-Up Console Lock
Create `dashboard/src/lib/security/console-lock.ts` and `POST /api/security/console-unlock`:
- Mints a signed, HttpOnly, SameSite=Lax cookie `hivra_console_unlock` with a 15-minute TTL bound to the current `userId` and session ID.
- Rate-limited at `5` failed attempts per minute per user.
- Required before sensitive interactive operations:
  - Opening interactive terminal sessions (`/api/instances/[id]/terminal/interactive`, `/api/hivra/agents/[id]/gvisor/terminal`).
  - Executing arbitrary commands on paired home hosts (`/api/infrastructure/lan-hosts/[id]/commands` for interactive exec).
  - Creating, revealing, or deleting Fleet Secrets (`/api/infrastructure/fleet/secrets`).
- Verification method:
  - **Self-host (`local` auth):** operator password verification (plus TOTP once TOTP is enabled).
  - **Hosted mode:** recent session auth freshness (`<= 15m`) or step-up re-verification hook.
- Direct CLI/MCP bearer tokens (`hvu_...`) bypass cookie lock only when the token carries the explicit high-privilege scope (`computers:exec` or `secrets:write`) minted at consent time.

### D3. Transactional Command Outbox, Host Security Posture (A–F), & Smart Triage Dismissal
- **Transactional Outbox (`afterCommit`):** Create `dashboard/src/lib/infrastructure/after-commit-dispatch.ts` so remote wake/dispatch notifications for `lan_host_commands` and provider operations are queued in memory during a DB transaction and fired **only after** commit succeeds—preventing phantom remote actions if a transaction rolls back.
- **Host Security Posture Scorecard (`dashboard/src/lib/infrastructure/host-posture.ts`):**
  - Pure scoring engine evaluating reported host facts across weighted checks:
    - Critical (10): SSH password auth enabled, SSH root password login, exposed cleartext ports (`21`, `23`, `512–514`), publicly exposed DB ports (`5432`, `3306`, `6379`, `27017`).
    - High (5): Host firewall disabled, high failed SSH sign-in count (`>= 20`), pending security updates.
    - Medium (2): Automatic security updates disabled, reboot required.
  - Produces `{ state: "waiting" | "stale" | "scored", score: 0..100 | null, grade: "A"|"B"|"C"|"D"|"F" | null, checks }`, surfaced on the Connected Servers and Host Mode detail pages.
- **Recurrence-Aware Triage Dismissal:**
  - Store dismissed "Needs Attention" alerts as `{ [issueId]: issue.sinceIso }` rather than a boolean set.
  - An alert stays hidden while `issue.sinceIso === dismissed[issueId]`, and automatically resurfaces if the issue clears and recurs with a new `since` timestamp.
  - Hosts in an active maintenance window downgrade alerts to `notice` severity instead of dropping them.

### D4. Local Full-Systemd Fake-VPS Test Node (`self-host/test-node/`)
Create a disposable local test container (`self-host/test-node/Dockerfile`, `up.sh`, `down.sh`, `README.md`):
- Runs Ubuntu 24.04 with real `systemd`, nested Docker, OpenSSH server, and `host.docker.internal` routing back to a local Hivra dev server.
- Enables developers and CI to test `server-enroll.sh`, `services/host-connector/`, and `self-host/install.sh` end-to-end on macOS or Linux with zero cloud provider spend.

---

## 5. Workstream E — Provider Contract Unification & Open-Core Extension Slots

### E1. Unified `ProviderHttpClient`, Capability Contracts & Proxmox REST API-Token Mode
- **`dashboard/src/lib/infrastructure/provider-http-client.ts`:**
  - Shared HTTP base for Hetzner, DigitalOcean, and Proxmox REST: `5s` connect timeout, `15s` request timeout, up to `3` retries with bounded exponential backoff on `429`/`5xx`, typed user-actionable `ProviderError`, and deterministic credential SHA-256 fingerprinting to prevent duplicate account connections.
- **`dashboard/src/lib/infrastructure/provider-contract.ts`:**
  - Declares composable capability interfaces (`ManagesServers`, `RunsGuestCommands`, `StoresBackups`) plus lifecycle hooks (`verify()`, `listDependents()`, `disconnect()`).
- **Proxmox REST API-Token Driver (`dashboard/src/lib/infrastructure/proxmox-api-client.ts`):**
  - Connects via `https://<host>:8006/api2/json` using a scoped Proxmox API token (`user@realm!tokenid=secret` with `PVEVMAdmin` / least-privilege VM permissions) and executes guest bootstrap commands through the QEMU Guest Agent (`POST /nodes/{node}/qemu/{vmid}/agent/exec`).
  - Offered alongside Hivra's existing SSH-based Proxmox mode (`dashboard/src/lib/infrastructure/proxmox-preflight.ts`), lowering onboarding friction and blast radius for homelab operators who do not want to expose root SSH.
  - **Compliance Note:** Any new API route containing `token` (e.g., `/api/infrastructure/connections/[id]/proxmox/token`) must be classified in `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts`.

### E2. Typed Open-Core Extension & Entitlement Registry (`dashboard/src/lib/extensions/`)
- Introduce a lightweight, zero-runtime-overhead extension registry in open-source `ashneil12/hivra`:
  - **Capabilities / Entitlements (`dashboard/src/lib/extensions/entitlements.ts`):** Core code asks `hasCapability(context, Capability.X)` and `getLimit(context, Limit.Y)` instead of branching directly on billing plans or hosted deployment flags. Default self-host evaluator enables all open-source features with no billing gates.
  - **Extension Slots (`dashboard/src/lib/extensions/registry.ts`):** Typed registration points for `navItems`, `settingsSections`, `pageProps`, and `mcpToolGuards`.
  - Downstream hosted repositories (`ashneil12/hivra-cloud`) register commercial adapters in a single bootstrap module rather than patching core dashboard files, cutting merge conflicts during `sync-from-public.sh`.
