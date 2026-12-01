# Shared Memory System Delivery Record

**Date:** 2026-12-01  
**Branch:** `shared_memory_system_hivra`  
**Spec:** [2026-12-01-shared-memory-system.md](2026-12-01-shared-memory-system.md) (amending [2026-10-07-shared-brain-and-agent-network.md](2026-10-07-shared-brain-and-agent-network.md))  
**Rollout Flag:** Gated behind `isAgentNetworkEnabled()` (Canary only; off in production until owner promotion).

## What Was Built (Delivered Locally, Pending PR Merge to `canary`)

1. **Tier A (`hivra_pg`) Schema & Store:**
   - Migration `dashboard/supabase/migrations/20261201100000_shared_memory_tier_a.sql` (plus updated `migrations-manifest.ts`, 380 migrations): 5 RLS-locked, service-role-SELECT-only tables (`hivra_org_brain_config`, `hivra_brain_pages`, `hivra_brain_page_revisions`, `hivra_brain_join_nonces`, `hivra_brain_enrollments`) and 15 `SECURITY DEFINER` RPCs.
   - TypeScript modules: `brain-types.ts`, `brain-store.ts`, `brain-consent.ts`.
   - Explicit one-time account opt-in with consent receipt (`SHARED_MEMORY_CONSENT_VERSION = "2026-12-01-v1"`), personal org auto-grant on `org`, append-only revision history with 1-click restore, full-text search (`tsvector` + GIN + `ILIKE` fallback), single-use nonces, and clean org/account erasure.
2. **Hivra Brain MCP Gateway, Token Auth & Tier B (`gbrain`) Transfer:**
   - `brain-token.ts`: `HIVRA_BRAIN_TOKEN_KEY` key-separated from `ENCRYPTION_KEY`, 1-hour audience-bound `hvra_brain_v1` tokens, Ed25519 challenge-response.
   - `brain-markdown.ts`: deterministic `gbrain`-compatible Markdown + YAML frontmatter + `[[wikilinks]]` + SHA-256 bundle export/import + secret-leak guard (`detectSensitiveMemoryContent`).
   - `brain-adapter.ts`: `HivraPostgresBrainAdapter`, `GbrainHttpBrainAdapter` (strict tool allowlist, server-held org credentials), `evaluateGbrainPlanEligibility` (`fleet` $19.99/mo Power, `command` $49/mo, and self-hosted with pool-accounted oversubscription + scale-to-zero profile), and lossless `migrateBrainBackend`.
   - `brain-mcp.ts`: JSON-RPC 2.0 MCP server exposing 6 tools (`memory_brief`, `memory_recall`, `memory_remember`, `memory_read`, `memory_forget`, `memory_list`), live B1 `authorizeNetworkRequest` on every call, untrusted-data provenance framing, char budgets, and content-free digest audit logging.
3. **`hivra-agent-link`, `hivra-mem` CLI, Runtime Seeding & Self-Host `gbrain`:**
   - Zero-dependency Node 20+ package in `services/hivra-agent-link/`: local `0600` Ed25519 keygen, token exchange, stdio MCP bridge, `hivra-mem` CLI, Claude Code `SessionStart` hook, and offline graceful degradation.
   - `dashboard/src/lib/hivra/brain-link-seed.ts`: zero-secret MCP config & guest seed scripts for Claude Code, Codex, Hermes, and Aeon (`.mcp.json` remains secret-free).
   - `services/gbrain-self-host/`: pinned `pgvector/pgvector:pg17` + `gbrain` private-bind Docker Compose setup.
4. **API Routes, Launch Wiring & Dashboard UI:**
   - Gateway routes: `/api/agent-network/brain/{challenge,token,join,mcp}`.
   - Account routes: `/api/account/shared-memory`, `/pages`, `/pages/[pageId]`, `/pages/[pageId]/revert`, `/export`, `/gbrain`, `/principals/[principalId]`.
   - Zero-regression additive wiring in `computer-contract.ts`, `agent-bootstrap.ts`, `launch-adapter.ts`, `agent-api.ts`, `/api/hivra/agents`, and `/api/hivra/agents/[id]`.
   - Dashboard UI: `SharedMemorySettingsPanel.tsx` on `/dashboard/settings/memory` (pre-opt-in disclosure, Memory Explorer with revision history & 1-click revert, connected agents revoke, Tier B `gbrain` card, Markdown export, confirmed erase) and opt-out toggle in `LaunchJourney.tsx`.

## Verified Commands & Results

- `cd dashboard && node scripts/test-agent-network-schema.cjs` -> **PASS**
- `cd dashboard && node scripts/test-agent-network-authorization.cjs` -> **PASS**
- `cd dashboard && node scripts/test-shared-memory-schema.cjs` -> **PASS** (real PGlite double-apply, role lockdown, consent, FTS, append-only revisions, nonces, cross-org isolation, cascade erase)
- `cd dashboard && node scripts/test-shared-memory-e2e.cjs` -> **PASS** (all 9 real E2E scenarios: real PGlite + real HTTP gateway + real `hivra-agent-link`/`hivra-mem` child processes + real Ed25519 keys + lossless `hivra_pg <-> gbrain` cutover)
- `node --test services/hivra-agent-link/test/link.test.mjs` -> **7/7 PASS**
- `cd dashboard && npx jest` (all agent-network, brain-link-seed, gateway/account routes, UI, LaunchJourney, and computer-contract suites) -> **PASS (0 failures)**
- `cd dashboard && npm run typecheck` -> **PASS (0 errors)**
- `cd dashboard && npx eslint` on all created/modified TS/TSX files -> **PASS (0 errors, 0 warnings)**
- `cd dashboard && npm run build` -> **PASS (Next.js 16.3.8 Turbopack production build)**

## Not Yet Verified (Pending Owner Action)

- Live Canary database migration application and Vercel Canary Git deployment (requires PR merge to `canary`).
- Disposable Canary VM acceptance test with live SSH box seeding (`brain-link-seed.ts`) and live hosted `gbrain` container provisioning (requires D2 hosting/capacity decision).
