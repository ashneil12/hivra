# Shared Memory System Delivery Record

**Date:** 2026-12-01  
**Branch:** `shared_memory_system_hivra` (synced with `origin/canary`)  
**Spec:** [2026-12-01-shared-memory-system.md](2026-12-01-shared-memory-system.md) (amending [2026-10-07-shared-brain-and-agent-network.md](2026-10-07-shared-brain-and-agent-network.md))  
**Rollout Gate:** Per-account explicit opt-in (starts OFF until the user clicks Enable Shared Memory and records a consent receipt; aligned with `origin/canary` commit `9f213fe6d`).

## What Was Built (Verified Locally & E2E, Ready for PR to `canary`)

1. **Tier A (`hivra_pg`) Schema, Multi-Agent Workflows & External Clients:**
   - Migrations `20261201100000_shared_memory_tier_a.sql` and `20261201110000_shared_memory_workflows_and_apps.sql` (plus `migrations-manifest.ts`, 561 migrations): 6 RLS-locked, service-role-SELECT-only tables (`hivra_org_brain_config`, `hivra_brain_pages`, `hivra_brain_page_revisions`, `hivra_brain_join_nonces`, `hivra_brain_enrollments`, `hivra_brain_external_clients`) and `SECURITY DEFINER` RPCs.
   - Optimistic concurrency (`expected_revision` -> `HN409`), atomic `hivra_brain_claim_handoff` (`FOR UPDATE` CAS), structured workflow `metadata` + `actor_label`, 4-section `hivra_brain_brief` (`Pinned Core`, `Active Handoffs`, `Connected Apps`, `Recent Pages`), append-only immutable revisions with 1-click restore, and clean cascade erasure.
2. **Hivra Brain MCP Gateway, Token Auth & Tier B (`gbrain`) Transfer:**
   - `brain-token.ts`: `HIVRA_BRAIN_TOKEN_KEY` key-separated from `ENCRYPTION_KEY`, 1-hour audience-bound `hvra_brain_v1` tokens, Ed25519 challenge-response.
   - `brain-markdown.ts`: deterministic `gbrain`-compatible Markdown + YAML frontmatter + `[[wikilinks]]` + SHA-256 bundle export/import + secret-leak guard (`detectSensitiveMemoryContent`).
   - `brain-adapter.ts`: `HivraPostgresBrainAdapter`, `GbrainHttpBrainAdapter` (strict tool allowlist, server-held org credentials), `evaluateGbrainPlanEligibility` (`fleet` $19.99/mo Power, `command` $49/mo, and self-hosted with pool-accounted oversubscription + scale-to-zero profile), and lossless `migrateBrainBackend`.
   - `brain-mcp.ts`: JSON-RPC 2.0 MCP server exposing 8 tools (`memory_brief`, `memory_recall`, `memory_remember`, `memory_read`, `memory_forget`, `memory_list`, `memory_handoff`, `memory_claim`), live B1 `authorizeNetworkRequest` on every call, untrusted-data framing, char budgets, and content-free digest audit logging.
3. **`hivra-agent-link`, `hivra-mem` CLI, Runtime Seeding & Self-Host `gbrain`:**
   - Zero-dependency Node 20+ package in `services/hivra-agent-link/`: local `0600` Ed25519 keygen, token exchange, stdio MCP bridge, `hivra-mem` CLI (including `handoff` and `claim`), Claude Code `SessionStart` hook, and offline graceful degradation.
   - `dashboard/src/lib/hivra/brain-link-seed.ts`: zero-secret MCP config & guest seed scripts for Claude Code, Codex, Hermes, and Aeon (`.mcp.json` remains secret-free).
   - `services/gbrain-self-host/`: pinned `pgvector/pgvector:pg17` + `gbrain` private-bind Docker Compose setup.
4. **Late Backfill, Agent Self-Porting Prompt & Connected/External Apps:**
   - `brain-port-prompt.ts`: generates ready-to-paste self-porting prompts (`connect_and_port` & `port_memory_only`) for any agent plus zero-secret MCP snippets for `claude_desktop`, `cursor`, `windsurf`, `local_cli`, and `custom_app`.
   - APIs: `/api/agent-network/brain/{challenge,token,join,mcp}` and `/api/account/shared-memory/{,pages,pages/[pageId],pages/[pageId]/revert,export,gbrain,principals/[principalId],backfill,port-prompt,clients}`.
   - Zero-regression additive wiring in `computer-contract.ts`, `agent-bootstrap.ts`, `launch-adapter.ts`, `agent-api.ts`, and `/api/hivra/agents/[id]/route.ts`.
5. **Onboarding & Management UI:**
   - `SharedMemorySettingsPanel.tsx` on `/dashboard/settings/memory`: pre-opt-in disclosure with optional 1-click import of `USER.md` & Composio connected apps, Backfill & Connect Existing Agents, Copy Self-Port Prompt generator, Connect External Apps & Clients, Workflow/App/Core Explorer filters with revision revert, Dedicated `gbrain` Engine (Tier B) card, Markdown export, and confirmed erase.
   - `AgentSharedMemoryCard.tsx` mounted in `/dashboard/agent/[id]`: per-agent live status, 1-click connect/suspend/revoke, and copyable self-port prompt.
   - `LaunchJourney.tsx`: inline pre-opt-in enable card and post-opt-in default-ON toggle (with per-launch opt-out).

## Verified Commands & Results

- `cd dashboard && node scripts/test-agent-network-schema.cjs` -> **PASS**
- `cd dashboard && node scripts/test-agent-network-authorization.cjs` -> **PASS**
- `cd dashboard && node scripts/test-shared-memory-schema.cjs` -> **PASS** (both migrations double-applied cleanly, role lockdown, HN409 concurrency, atomic `claim_handoff`, 4-section `brief`, external client registration, cascade erase)
- `cd dashboard && node scripts/test-shared-memory-e2e.cjs` -> **PASS** (all **12** real E2E scenarios: real PGlite + real HTTP gateway + real `hivra-agent-link`/`hivra-mem` child processes + real Ed25519 keys + lossless `hivra_pg <-> gbrain` cutover + multi-agent handoff/claim race + backfill/self-port prompt + external Cursor IDE client + instant revoke + cascade erase)
- `node --test services/hivra-agent-link/test/link.test.mjs` -> **7/7 PASS**
- `cd dashboard && npx jest` (all agent-network, brain-link-seed, gateway/account routes, backfill/port-prompt/clients, UI, `AgentSharedMemoryCard`, `LaunchJourney`, and `computer-contract` suites) -> **PASS (0 failures)**
- `cd dashboard && npm run typecheck` -> **PASS (0 errors)**
- `cd dashboard && npx eslint` on all created/modified TS/TSX files -> **PASS (0 errors)**
- `cd dashboard && npm run build` -> **PASS (Next.js 16.4.6 Turbopack production build, 385/385 static pages)**

## Not Yet Verified (Pending Owner Merge / Live Acceptance)

- Live Canary Supabase migration application and Vercel Canary Git deployment (occurs after PR merge into `canary`).
- Disposable Canary VM acceptance test with live SSH box seeding (`brain-link-seed.ts`) and live hosted `gbrain` container provisioning (awaits D2 hosting/capacity decision).

## Wave 4 Additions (Episodic Zoom Trees, Hybrid RRF, Review Memory, Importer & Scale-to-Zero `gbrain-runner`)
- **Migration `20261201170000_shared_memory_episodes_hybrid_review.sql`:** Adds RLS-locked `hivra_brain_episodes` (prompt-cache-stable binary summary trees + `hivra_brain_append_episode` / `hivra_brain_get_episode_view` / `hivra_brain_zoom_episode`), `hivra_brain_page_embeddings` + pure-SQL `hivra_brain_cosine_similarity` + `hivra_brain_search_hybrid` (BM25 + vector cosine RRF), and `hivra_brain_review_proposals` (`approve` / `reject` / 1-click `undo` snapshots), plus updated `hivra_brain_erase_all_pages` cascade.
- **Embeddings, Curator & 11 MCP Tools:** `brain-embeddings.ts` (`local-trigram-v1` + optional OpenAI-compatible remote endpoint), `brain-dream-curator.ts` (quiet-hours duplicate/stale/mistake curator with `isSafeLessonProposal` anti-contamination guard), `memory_log_episode` / `memory_zoom` / `memory_propose_lesson` + `source_node_id` provenance in `brain-mcp.ts` and `hivra-mem` CLI.
- **External Importer, Review Inbox, Morning Brief & UI:** `brain-importer.ts` (ChatGPT, Claude, Gemini, Markdown with secret scrubbing), 4 account routes (`/import`, `/review`, `/episodes`, `/morning-brief`), and full interactive cards in `SharedMemorySettingsPanel.tsx`.
- **Scale-to-Zero Hosted `gbrain` Supervisor (`services/gbrain-runner/`):** Wraps unmodified pinned upstream `garrytan/gbrain@v0.60.791.0` with ~300ms on-demand wake, per-org isolation, timing-safe Bearer auth, and idle sleep reaper (0 MB idle RAM).
- **15-Scenario Real E2E Proof:** `test-shared-memory-e2e.cjs` + `test-shared-memory-schema.cjs` + `services/hivra-agent-link/test/link.test.mjs` + `services/gbrain-runner/test/runner.test.mjs`, all wired into CI via `shared-memory-e2e-and-schema.test.ts`.
