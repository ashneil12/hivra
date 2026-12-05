# Execution Plan: Self-Host Operations, MCP Distribution, Diagnostics & Security Guardrails

**Status:** Ready for phased execution (2026-12-04)  
**Design Specification:** [2026-12-04-self-host-ops-mcp-and-guardrails-design.md](./2026-12-04-self-host-ops-mcp-and-guardrails-design.md)  
**Target Repository:** `ashneil12/hivra` (Apache-2.0, PRs against `canary`)  
**Delivery Principles:**
1. Every phase ships as 1–2 small, independently verifiable PRs against `canary` without breaking hosted Vercel builds or existing self-host installs.
2. All Postgres migrations are append-only, use unique 14-digit timestamps, enable RLS with `service_role`-only grants, regenerate `dashboard/src/lib/generated/migrations-manifest.ts`, and pass migration hygiene checks.
3. Every phase ends with **real end-to-end QA** (live Docker Compose boot, real browser verification, real MCP handshake, or real ZIP inspection)—never unit tests or `npm run build` alone.

---

## 1. Phase Dependency Graph & Sequencing

```mermaid
flowchart LR
  P0["Phase 0: P0 Setup Code"] --> P1["Phase 1: Self-Host Day-1/Day-2 Ops"]
  P1 --> P2["Phase 2: Redacted Support Bundle"]
  P1 --> P3A["Phase 3a: Accountless Install MCP"]
  P3A --> P3B["Phase 3b: Remote Hub MCP + OAuth 2.1"]
  P0 --> P4A["Phase 4a: Audit Ratchet + Console Lock"]
  P4A --> P4B["Phase 4b: Outbox, Posture, Triage + Test Node"]
  P4B --> P5A["Phase 5a: Unified Provider + Proxmox API Token"]
  P5A --> P5B["Phase 5b: Open-Core Extension Slots"]
```

**Parallelizable Tracks:**
- Once **Phase 0** merges, **Phase 1** and **Phase 4a** can run in parallel.
- Once **Phase 1** merges, **Phase 2** (Support Bundle) and **Phase 3a** (Install MCP) can run in parallel.

---

## 2. Standard Pre-Push Verification Commands

Run the commands matching each phase's risk level before opening a PR:

```bash
# 1. Public tree hygiene (run after staging new/edited files)
node scripts/release/public-tree-hygiene.mjs

# 2. Test wiring guard (every new test file must be executed by CI)
node dashboard/scripts/check-test-wiring.cjs

# 3. Migration manifest + hygiene (whenever adding SQL under dashboard/supabase/migrations/)
node dashboard/scripts/generate-migrations-manifest.cjs
node dashboard/scripts/check-supabase-migration-hygiene.cjs --base origin/canary --head HEAD

# 4. Standalone self-host build + public artifact check (whenever touching dashboard/)
cd dashboard && HIVRA_AUTH_MODE=local HIVRA_STANDALONE_BUILD=1 npm run build -- --webpack
cd dashboard && npm run verify:public-artifact

# 5. CLI & self-host script tests
node --test services/hivra-cli/test/cli.test.mjs
node --test self-host/scripts/generate-secrets.test.mjs self-host/scripts/install.test.mjs
```

---

## 3. Phase-by-Phase Execution Runbook

### Phase 0 (P0 Security): One-Time Terminal Setup Code for Self-Host
- **Risk Tier:** `high` (auth boundary)
- **PR Size:** 1 focused PR

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/self-host/setup-code.ts`, `dashboard/src/lib/self-host/__tests__/setup-code.test.ts`, `self-host/scripts/setup-code.mjs`, `self-host/scripts/setup-code.test.mjs` |
| **Files to Modify** | `dashboard/src/app/api/self-host/auth/setup/route.ts`, `dashboard/src/lib/self-host/config.ts`, `self-host/scripts/entrypoint.sh`, `self-host/install.sh`, self-host first-run setup UI component |
| **Migrations** | None (stored atomically on `/data/install/setup-code.json`, mode `0600`) |
| **CI / CodeQL Pitfalls** | Use `crypto.randomInt` (never `bytes[i] % alphabet.length`). Use constant-time scrypt verify. Ensure `GET /api/self-host/auth/setup` never leaks the code or hash. |
| **Automated Checks** | `cd dashboard && npx jest src/lib/self-host/__tests__/setup-code.test.ts`, `node --test self-host/scripts/setup-code.test.mjs`, `check-test-wiring.cjs`, `public-tree-hygiene.mjs`, standalone build |
| **Real QA** | Boot fresh self-host stack with `HIVRA_SETUP_CODE_REQUIRED=1`; open setup page in browser; verify wrong code returns `403` and 6th attempt returns `429`; run `setup-code.mjs show` inside container, enter valid code, confirm operator claim succeeds and `/data/install/setup-code.json` is deleted. |
| **Exit Criteria** | Public self-host installs cannot be claimed without the terminal setup code; existing loopback `--local --yes` automation still passes. |
| **Rollback** | Revert PR; existing configured installations already have `password_hash` in `self_host_operator_settings` and are unaffected. |

---

### Phase 1: Self-Host Day-1/Day-2 Ops (`--check`, Auto-HTTPS, Tunnel, `hivra-panel` CLI, In-UI Updates)
- **Risk Tier:** `high` (installer, backups, upgrades, DB migration)
- **PR Size:** 2 PRs — **1a:** `install.sh` (`--check`, `--auto-https`, `--tunnel-token`, `--local`) + `self-host/hivra-panel` CLI; **1b:** `self_host_panel_updates` migration + Settings UI + `updater` cron worker.

| Category | Details |
| --- | --- |
| **Files to Create** | `self-host/hivra-panel`, `self-host/docker-compose.tunnel.yml`, `self-host/scripts/panel-update-worker.mjs`, `self-host/scripts/hivra-panel.test.mjs`, `dashboard/supabase/migrations/<YYYYMMDDHHMMSS>_self_host_panel_updates.sql`, `dashboard/src/lib/self-host/panel-updates.ts`, `dashboard/src/app/api/self-host/updates/route.ts`, `dashboard/src/app/api/self-host/backups/schedule/route.ts` |
| **Files to Modify** | `self-host/install.sh`, `self-host/Caddyfile`, `self-host/Dockerfile`, `self-host/scripts/generate-secrets.mjs`, `dashboard/src/lib/generated/migrations-manifest.ts`, self-host Settings UI |
| **Migrations** | `<YYYYMMDDHHMMSS>_self_host_panel_updates.sql`: creates `public.self_host_panel_updates` (RLS + `service_role` only) and adds `backup_schedule jsonb` to `public.self_host_operator_settings`. Regenerate manifest + run migration hygiene. |
| **CI / CodeQL Pitfalls** | Never put literal `<n>-<n>-<n>-<n>.sslip.io` or raw public IPv4s in tests or scripts (violates `public-tree-hygiene.mjs`). Avoid polynomial trailing-slash regexes in URL/domain normalization. Validate `target_version` strictly (`^[0-9A-Za-z._-]+$`) before passing to shell `upgrade`. |
| **Automated Checks** | `node --test self-host/scripts/install.test.mjs self-host/scripts/hivra-panel.test.mjs`, Jest tests for `panel-updates.ts` and API routes, migration hygiene, standalone build, `verify:public-artifact` |
| **Real QA** | Run `install.sh --check` on Linux & macOS; run `hivra-panel backup` then `hivra-panel restore` against a live self-host Compose stack and verify operator login + DB rows survive intact; queue an update via Settings UI and verify `hivra-panel updater` claims, backs up, and marks completion without `docker.sock` mounted in `hivra`. |
| **Exit Criteria** | One-command install works with domain, `--auto-https`, `--tunnel-token`, and `--local`; `backup`/`restore`/`upgrade`/`domain` verified live. |
| **Rollback** | Operator runs `hivra-panel restore <pre-upgrade-timestamp>`; DB migration is strictly additive (`create table if not exists` / `add column if not exists`). |

---

### Phase 2: Redacted Diagnostic Support Bundle (Web + `hivra doctor --bundle`)
- **Risk Tier:** `normal` (read-only diagnostic export, high secret-leak sensitivity)
- **PR Size:** 1 PR

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/support-bundle/redactor.ts`, `dashboard/src/lib/support-bundle/bundle.ts`, `dashboard/src/lib/support-bundle/__tests__/redactor.test.ts`, `dashboard/src/app/api/self-host/support-bundle/route.ts`, `services/hivra-cli/src/redactor.mjs` |
| **Files to Modify** | `services/hivra-cli/src/doctor.mjs`, `services/hivra-cli/src/cli.mjs`, `services/hivra-cli/test/cli.test.mjs`, self-host Settings UI (Download Support Bundle button) |
| **Migrations** | None |
| **CI / CodeQL Pitfalls** | Avoid ReDoS in redactor regexes (use bounded quantifiers and linear scans where appropriate). Redact logs as one joined string so multi-line PEM keys cannot split across lines. Enforce a hard 1 MB tail read cap before splitting into 500 lines. |
| **Automated Checks** | Exhaustive Jest + `node --test` adversarial redaction suite (PEM keys, truncated base64, DSN `user:pass@`, `Bearer`, `hvu_`/`sk-`/`ghp_`, nested JSON keys, exact runtime env secret substrings), `check-test-wiring.cjs`, standalone build |
| **Real QA** | Plant synthetic canary secret strings into `.env` and container logs, download the ZIP from `GET /api/self-host/support-bundle` and generate via `hivra doctor --bundle`, unzip both, and `grep` to confirm zero planted secrets appear anywhere in any file. |
| **Exit Criteria** | Both web and CLI support bundles unzip cleanly, contain accurate health/version/log diagnostics, and pass 100% of redaction tests. |
| **Rollback** | Revert PR; purely additive endpoint and CLI flag. |

---

### Phase 3a: Accountless Install MCP (`POST /api/mcp/install` & `/mcp`)
- **Risk Tier:** `high` (public unauthenticated endpoint with outbound network checks — SSRF sensitive)
- **PR Size:** 1 PR

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/mcp/install-mcp.ts`, `dashboard/src/lib/mcp/install-plan.ts`, `dashboard/src/lib/mcp/install-checks.ts`, `dashboard/src/lib/mcp/__tests__/install-mcp.test.ts`, `dashboard/src/lib/mcp/__tests__/install-checks-ssrf.test.ts`, `dashboard/src/app/api/mcp/install/route.ts` |
| **Files to Modify** | `dashboard/next.config.ts` (optional rewrite `/mcp` → `/api/mcp/install` when enabled), `docs/STATUS.md` |
| **Migrations** | None |
| **CI / CodeQL Pitfalls** | **SSRF is the #1 CodeQL & security risk:** Never pass user-supplied URLs directly to `fetch()`. Always resolve DNS first, reject all private/reserved IPv4 & IPv6 CIDRs (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `100.64.0.0/10`, `::1`, `fc00::/7`, `fe80::/10`), and dial the pinned public IP with explicit `Host` / SNI and `redirect: "error"`. Rate-limit network check tools to `20/min/IP`. |
| **Automated Checks** | Unit tests for JSON-RPC 2.0 protocol versions, `plan_install` state machine for all 5 targets, `check_server_report` parser, and SSRF deny-list tests covering IPv4, IPv6, IPv4-mapped IPv6 (`::ffff:127.0.0.1`), and redirects. |
| **Real QA** | Point Claude Code (`claude mcp add --transport http hivra-local http://127.0.0.1:3000/api/mcp/install`) at a running dev server; run `plan_install` → `install.sh --check` → `check_server_report` end-to-end and verify clean JSON-RPC responses and zero secret prompts. |
| **Exit Criteria** | Full interactive install plan and server report check work in a real MCP client; all SSRF bypass tests rejected. |
| **Rollback** | Remove route/rewrite; stateless and zero DB impact. |

---

### Phase 3b: Remote Control-Plane Streamable HTTP MCP + OAuth 2.1 Discovery
- **Risk Tier:** `high` (OAuth 2.1, bearer token issuance, remote tool execution)
- **PR Size:** 1–2 PRs

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/supabase/migrations/<YYYYMMDDHHMMSS>_mcp_oauth_clients_and_codes.sql`, `dashboard/src/lib/mcp/oauth.ts`, `dashboard/src/lib/mcp/hub-tools.ts`, `dashboard/src/lib/mcp/hub-mcp-server.ts`, `dashboard/src/app/api/mcp/hub/route.ts`, `dashboard/src/app/.well-known/oauth-protected-resource/route.ts`, `dashboard/src/app/.well-known/oauth-authorization-server/route.ts`, `dashboard/src/app/.well-known/mcp/server-card.json/route.ts`, `dashboard/src/app/api/oauth/register/route.ts`, `dashboard/src/app/api/oauth/token/route.ts`, `dashboard/src/app/api/oauth/revoke/route.ts`, `dashboard/src/app/dashboard/oauth/authorize/page.tsx` |
| **Files to Modify** | `dashboard/src/lib/infrastructure/cli-auth.ts`, `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts`, `dashboard/src/lib/generated/migrations-manifest.ts`, `docs/STATUS.md` |
| **Migrations** | `<YYYYMMDDHHMMSS>_mcp_oauth_clients_and_codes.sql` (RLS enabled, `service_role` only). Regenerate manifest + run migration hygiene. |
| **CI / CodeQL Pitfalls** | **Mandatory compliance classification:** Register `oauth/token` under `NOT_A_NEW_TOKEN_ACTION` in `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts` (OAuth 2.1 bearer exchange, not a crypto/billing token). Enforce PKCE `S256` only (reject `plain`). Validate redirect URIs strictly (`https:` or loopback `http:`). Scrub secret args in MCP audit logs. |
| **Automated Checks** | Jest tests for OAuth PKCE flow, scope enforcement (`hub:read` / `hub:write` / `hub:exec`), dynamic client registration rate limits, tool parity with `services/hivra-cli/src/mcp-server.mjs`, `token-geo-surfaces.test.ts`, migration hygiene, standalone build |
| **Real QA** | Connect a real MCP client via OAuth 2.1 discovery against a local/canary instance, complete browser consent for `hub:read`, verify read tools succeed and write/exec tools return clear scope-denial errors, then revoke the token and verify immediate `401`. |
| **Exit Criteria** | Remote MCP discovery, OAuth 2.1 PKCE consent, scoped tool execution, and revocation all pass live QA. |
| **Rollback** | Disable `/api/mcp/hub` and `/api/oauth/*` routes; existing `cli_hub_tokens` and local stdio `@hivra/cli` MCP remain untouched. |

---

### Phase 4a: CI Audit Coverage Ratchet & 15-Minute Console Lock
- **Risk Tier:** `high` (security & CI gate)
- **PR Size:** 1 PR

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/scripts/check-audit-coverage.cjs`, `dashboard/scripts/__tests__/check-audit-coverage.test.ts`, `dashboard/src/lib/security/console-lock.ts`, `dashboard/src/lib/security/__tests__/console-lock.test.ts`, `dashboard/src/app/api/security/console-unlock/route.ts` |
| **Files to Modify** | Mutating routes under `dashboard/src/app/api/{self-host,cli,infrastructure,hivra/agents,vault,mcp}/` (exporting `AUDIT_POLICY`), interactive terminal / host exec / Fleet Secrets routes (enforcing Console Lock for browser sessions), CI workflow running `check-audit-coverage.cjs` |
| **Migrations** | None |
| **CI / CodeQL Pitfalls** | Ensure `check-audit-coverage.cjs` handles both `export async function POST` and `export const POST = ...`. Keep Console Lock cookie `HttpOnly`, `SameSite=Lax`, `Secure` (on HTTPS), and HMAC-signed with `HIVRA_LOCAL_JWT_SECRET` / `API_SERVER_KEY`. |
| **Automated Checks** | `node dashboard/scripts/check-audit-coverage.cjs`, Jest tests for Console Lock TTL/tamper/rate-limit, `check-test-wiring.cjs`, standalone build |
| **Real QA** | Attempt to open an interactive terminal or reveal a Fleet Secret in browser without unlocking → verify step-up modal appears; enter wrong password 6 times → verify `429`; enter valid password → verify 15-minute unlock succeeds and expires cleanly. |
| **Exit Criteria** | 100% of in-scope mutating routes declare `AUDIT_POLICY`, CI enforces the exemption ceiling, and Console Lock gates high-impact browser actions. |
| **Rollback** | Revert PR; stateless cookie and CI script. |

---

### Phase 4b: Transactional Command Outbox, Host Security Posture (A–F), Smart Triage Dismissal & Local Systemd Test Node
- **Risk Tier:** `normal`
- **PR Size:** 1–2 PRs

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/infrastructure/after-commit-dispatch.ts`, `dashboard/src/lib/infrastructure/host-posture.ts`, `dashboard/src/lib/infrastructure/__tests__/host-posture.test.ts`, `dashboard/src/lib/infrastructure/triage-dismissal.ts`, `self-host/test-node/Dockerfile`, `self-host/test-node/up.sh`, `self-host/test-node/down.sh`, `self-host/test-node/README.md` |
| **Files to Modify** | `dashboard/src/app/api/infrastructure/lan-hosts/[id]/commands/route.ts`, `services/hivra-cli/src/host-daemon.mjs` (reporting posture facts on heartbeat), Host/Infrastructure detail UI (Posture A–F badge + Needs Attention dismissal) |
| **Migrations** | Optional small additive column if storing `dismissed_issues jsonb` on operator/user preferences (RLS + `service_role` only, regenerate manifest). |
| **CI / CodeQL Pitfalls** | Ensure `self-host/test-node/` uses no hardcoded credentials or private hostnames (`public-tree-hygiene.mjs`). |
| **Automated Checks** | Jest suites for `after-commit-dispatch`, `host-posture` A–F grades + `waiting|stale|scored` states, `triage-dismissal` recurrence resurfacing, `node --test services/hivra-cli/test/cli.test.mjs` |
| **Real QA** | Boot `self-host/test-node/up.sh` locally, enroll it against local Hivra, verify Posture A–F scorecard renders from real reported host facts, dismiss a warning, simulate a new occurrence with updated `since`, and verify it resurfaces. |
| **Exit Criteria** | Zero phantom dispatches on rolled-back writes, live A–F posture scorecards, recurrence-aware dismissal, and working zero-spend local systemd test node. |
| **Rollback** | Revert PR; additive UI and local dev harness. |

---

### Phase 5a: Unified Provider Client/Contract & Proxmox REST API-Token Driver
- **Risk Tier:** `high` (infrastructure credentials & VM provisioning)
- **PR Size:** 1–2 PRs

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/infrastructure/provider-http-client.ts`, `dashboard/src/lib/infrastructure/provider-contract.ts`, `dashboard/src/lib/infrastructure/proxmox-api-client.ts`, `dashboard/src/lib/infrastructure/__tests__/provider-http-client.test.ts`, `dashboard/src/lib/infrastructure/__tests__/proxmox-api-client.test.ts` |
| **Files to Modify** | `dashboard/src/lib/infrastructure/hetzner-cloud.ts`, `dashboard/src/lib/infrastructure/digitalocean-store.ts`, `dashboard/src/lib/infrastructure/connection-store.ts`, `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts` (if adding any `/proxmox/token` route), Infrastructure connection UI (SSH vs API-token selector for Proxmox) |
| **Migrations** | Additive column/enum support for Proxmox API-token auth mode if needed (encrypted at rest using existing `ENCRYPTION_KEY`, RLS + `service_role` only). |
| **CI / CodeQL Pitfalls** | Never log raw Proxmox API tokens; store encrypted; fingerprint with keyed HMAC/SHA-256 to prevent duplicate connection entries. Classify any new `token` API route in `token-geo-surfaces.test.ts`. |
| **Automated Checks** | Jest tests for retry/backoff, `ProviderError` mapping, credential fingerprint dedupe, Proxmox API client mock/contract tests, `token-geo-surfaces.test.ts`, standalone build |
| **Real QA** | Connect a Proxmox VE host using a scoped API token (`user@realm!tokenid=secret`), list nodes/VMs, run a QEMU Guest Agent preflight check, and verify disconnect warns about dependent computers before unlinking. |
| **Exit Criteria** | Hetzner, DigitalOcean, and Proxmox share one HTTP retry/error client; Proxmox API-token mode works end-to-end alongside existing SSH mode. |
| **Rollback** | Existing SSH Proxmox connections remain unchanged; API-token mode can be feature-flagged off without impacting existing hosts. |

---

### Phase 5b: Typed Open-Core Extension & Entitlement Registry
- **Risk Tier:** `normal` (architectural refactor; must preserve zero behavior change in standalone and hosted builds)
- **PR Size:** 1 PR

| Category | Details |
| --- | --- |
| **Files to Create** | `dashboard/src/lib/extensions/entitlements.ts`, `dashboard/src/lib/extensions/registry.ts`, `dashboard/src/lib/extensions/__tests__/registry.test.ts` |
| **Files to Modify** | Selected core dashboard nav/settings/MCP guard call sites to query `hasCapability(...)` / `getExtensions()` instead of checking deployment-specific env flags directly |
| **Migrations** | None |
| **CI / CodeQL Pitfalls** | Open-source core must never reference private package names, billing plan names, or commercial routes (`verify:public-artifact` + `public-tree-hygiene.mjs`). |
| **Automated Checks** | Jest tests for default self-host entitlements and extension slot registration, `npm run verify:public-artifact`, standalone build |
| **Real QA** | Verify standalone self-host build renders clean navigation with zero billing/commercial chrome, and confirm downstream `hivra-cloud` adapter can register a custom nav/settings slot cleanly without editing core files. |
| **Exit Criteria** | Core capability checks flow through `entitlements.ts`, standalone build passes `verify:public-artifact`, and zero regressions in existing dashboard tests. |
| **Rollback** | Revert PR; pure TypeScript refactor with no schema changes. |

---

## 4. Master Execution Checklist

- [x] **Phase 0:** One-time terminal Setup Code (`SetupCode`, `setup/route.ts`, UI prompt, `install.sh` + `entrypoint.sh`)
- [x] **Phase 1a:** `install.sh` (`--check`, `--auto-https`, `--tunnel-token`, `--local`) + `self-host/hivra-panel` CLI
- [x] **Phase 1b:** `self_host_panel_updates` migration + APIs (`/api/self-host/updates`, `/api/self-host/backups/schedule`) + `flock`-guarded `updater` worker
- [x] **Phase 2:** Shared `SecretRedactor` + `GET /api/self-host/support-bundle` + `hivra doctor --bundle` + Settings UI link
- [x] **Phase 3a:** Accountless Install MCP (`POST /api/mcp/install`, SSRF-pinned checks)
- [x] **Phase 3b:** Remote Control-Plane Streamable HTTP MCP (`/api/mcp/hub`) + OAuth 2.1 discovery & consent
- [x] **Phase 4a:** CI write-route audit coverage ratchet (`check-audit-coverage.cjs`) + 15-min Console Lock (`console-lock.ts` + `/api/security/console-unlock`)
- [x] **Phase 4b:** Transactional command outbox + Host Security Posture (A–F) + recurrence-aware triage + `self-host/test-node/`
- [x] **Phase 5a:** Unified `ProviderHttpClient` / capability contract + Proxmox REST API-token driver
- [x] **Phase 5b:** Typed Open-Core Extension & Entitlement Registry (`dashboard/src/lib/extensions/`)
