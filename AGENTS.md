# Repo Working Instructions

## Two-Repository Split (Binding)

Hivra is split across two repositories with strict ownership boundaries:

- **This repository (`hivra-cloud/hivra`, PUBLIC Apache-2.0):** Strictly the open-source, standalone self-hostable core control plane (`dashboard/`), `self-host/` Docker stack, `services/hivra-cli/` (`@hivra/cli`, Host Mode daemon, MCP server), `services/host-connector/`, `dashboard/provisioner/`, `agent-overlay/`, `apps/desktop/HivraDesktop/`, and public `skills/`.
<!-- instructions-drift:ignore-next-line: lists private hivra-cloud-only paths -->
- **Managed SaaS repository (`ashneil12/hivra-cloud`, PRIVATE):** Owns the managed hosting deployments (`hivra.cloud` and `canary.hermesos.cloud`, self-hosted on OpenShip; legacy Vercel projects are paused and retired), commercial marketing/editorial/token routes (`/blog`, `/pricing`, `/compare`, `/checkout`, `/token`, `/tokenomics`, `LITEPAPER.md`, `TOKENOMICS.md`, `WHITEPAPER.md`), Clerk/Stripe/Apple IAP billing & webhooks (`/api/billing/*`, `/api/webhooks/{stripe,clerk,apple}`), managed ops routes & `fleet-*` ops scripts (`/api/ops/*`, `/dashboard/ops/*`), and `apps/macos/HivraMac`.
<!-- instructions-drift:ignore-next-line: lists private hivra-cloud-only paths blocked by public-tree-hygiene -->
- **Mechanical private-path CI fence:** `Current tree safety` (`scripts/release/public-tree-hygiene.mjs`) automatically blocks PRs that add `hivra-cloud`-only paths (`LITEPAPER.md`, `TOKENOMICS.md`, `WHITEPAPER.md`, `apps/macos/HivraMac/`, `/pricing`, `/blog`, `/compare`, `/checkout`, `/token`, `/api/billing`, `/api/ops`, `/api/webhooks/{apple,clerk,stripe}`, `fleet-*` scripts, `scripts/sync-from-public.sh`) with `private-managed-only-path`. Never bypass this check; author managed-hosting changes directly in private `ashneil12/hivra-cloud`.
- **No Vercel deployments (retired) & no managed deploys from this repository:** Managed hosting (`hivra.cloud` and `canary.hermesos.cloud`) runs on self-hosted OpenShip and deploys exclusively from private `ashneil12/hivra-cloud`. Legacy Vercel projects are paused/retired — never unpause Vercel and never run `vercel deploy`, `vercel --prod`, `vercel redeploy`, `vercel promote`, `vercel rollback`, `vercel alias set`, or `vercel link`.
<!-- instructions-drift:ignore-next-line: references downstream sync script in private hivra-cloud -->
- **Sync flow (no fork drift):** Open-source core improvements ship in `hivra-cloud/hivra` via PR against `canary` (and `main` releases) and sync downstream into `ashneil12/hivra-cloud` via `./scripts/sync-from-public.sh canary`. Never add commercial marketing pages, billing/token routes, managed fleet ops scripts, or closed-source macOS app code back into `hivra-cloud/hivra`.

## Product Source of Truth

For what is available today (what launches, where, and what is in preview), `docs/STATUS.md` is the single source of truth, together with the owner decisions it records. Do not infer availability from a roadmap, spec, verification note or dated packet. If you change a launch catalog or a status label, update `docs/STATUS.md` in the same pull request. If you find a document that contradicts it, fix that document.

For everything else, use product documentation in this order:

1. `VISION.md` and `docs/PRODUCT-ARCHITECTURE.md`
2. the current approved design specification for the affected subsystem
3. `ROADMAP.md` and the current implementation plan
4. verified current code and tests
5. historical plans only as background

The canonical agent-computers design is `docs/superpowers/specs/2026-08-24-hivra-agent-computers-design.md`.
The self-host & two-repository split design is `docs/superpowers/specs/2026-12-01-self-host-and-repo-split-design.md`.

Documents marked historical or superseded must not override the canonical vision. When documentation and implementation disagree, state whether the discrepancy is unimplemented target behavior, documentation drift, or a code defect before changing either side.

Keep current and target behavior visibly distinct. Do not claim that a runtime, provider, access surface, task, fleet state, security control, self-host flow, or open-source release exists until its implementation and acceptance evidence exist. Never fabricate progress percentages, queued execution, subagents, completion, or success.

Owner decision (2026-09-30): copy may call Hivra open source and self-hostable and link the repository (https://github.com/hivra-cloud/hivra). The licence file in the repository is authoritative. Never say "public domain". Do not name the licence in marketing copy.

- Commit each successfully confirmed fix, feature, or milestone.
- Work on a branch and use a pull request unless the repository owner has explicitly selected another contribution flow.
- **End-to-end execution (default):** Once a task is assigned, execute through investigation, implementation, adjacent bug fixes, verification, PR creation, and merging verified PRs into `canary` without pausing to ask for confirmation between steps. Make sensible technical defaults yourself. Still never purchase capacity, publish external releases, or mutate production environments without the owner's go-ahead, and never run Vercel CLI commands from this open-source repository.
- Every real bug fix should include a regression test unless there is a specific reason it cannot. If a test is not added, write down the reason.
- Prefer root-cause fixes. Do not hide failures behind retries, fallbacks, or friendlier logging unless diagnosis shows that is the correct fix.
- Add useful error logging where it helps find the real cause, especially at integration boundaries, but do not treat logging as the fix by itself.

## Shipping in public (binding)

Everything in this repository is public (Apache-2.0): every branch, commit message, PR title and description, review comment, and doc. Write as if a partner, competitor, or customer will read it.

- Never put commercial or partnership details in the repository or on GitHub: deal terms, letters of intent, credit or discount amounts agreed with a partner, pricing negotiations, partner contact names or handles, or partnerships that have not been announced. Keep them in private notes.
- Describe product work neutrally by what the open-source core does.
- Never commit commercial-only routes, managed hosting ops scripts, private hostnames/IPs, or secrets into `hivra-cloud/hivra`. Those belong in private `ashneil12/hivra-cloud`.
- If any of the above lands by mistake, edit the PR description or comment and tell the owner. Rewriting published history is a separate, owner-approved decision.

## Repository map

Use this map to locate active code quickly. Dated plans, packets, and historical snapshots live under `docs/release/` and `docs/README.md#dated-records` — never treat dated records as current instructions.

| Path | Owns |
| --- | --- |
| `dashboard/` | Standalone Next.js self-hostable core control plane, core API routes, Postgres/Supabase migrations (`dashboard/supabase/migrations/`), provisioner scripts, and Jest/Playwright tests |
| `self-host/` | 1-command Docker Compose self-host stack (`Dockerfile`, `install.sh`, Caddy, Postgres, PostgREST, browser first-run setup) |
| `services/hivra-cli/` | Zero-dependency `@hivra/cli` (browser PKCE login, spare-laptop Host Mode daemon, LAN discovery, coding-agent MCP auto-installer, stdio MCP server) |
| `services/host-connector/` | Outbound NAT-friendly connector for home/office servers |
| `agent-overlay/` | Agent runtime overlay and tests |
| `apps/desktop/HivraDesktop/` | Open-source Windows & Linux Tauri/Rust app (`cargo test`), Host Mode & `hivra://` deep links |
| `skills/` | Public user/agent skills (`hivra-hub`, `hivra-self-host`) |
| `.codex/skills/` | Repo-internal verification & authoring skills |
| `docs/STATUS.md` | Single source of truth for what is available today vs preview vs planned |

**Branch & PR flow:** Open feature and fix PRs for the open-source core against `canary` (and release PRs to `main`, which builds `ghcr.io/ashneil12/hivra`). Managed SaaS changes go directly to private `ashneil12/hivra-cloud`. Never push directly to protected branches and never pass `--admin` to `gh pr merge`.

## Pre-push checks and common CI guards

Run the checks relevant to your diff before pushing:

- **Standalone self-host build:** `cd dashboard && HIVRA_AUTH_MODE=local HIVRA_STANDALONE_BUILD=1 npm run build -- --webpack` (matches `self-host/Dockerfile`) and `npm run verify:public-artifact`.
- **Supabase/Postgres migrations (`dashboard/supabase/migrations/`):** Append-only, unique 14-digit timestamp prefix, RLS enabled with `service_role`-only grants unless explicitly scoped. Always regenerate `dashboard/src/lib/generated/migrations-manifest.ts` with `node dashboard/scripts/generate-migrations-manifest.cjs` and run `node dashboard/scripts/check-supabase-migration-hygiene.cjs --base origin/canary --head HEAD`.
- **Public tree hygiene:** Run `node scripts/release/public-tree-hygiene.mjs` after staging new files (blocks local home-directory paths, raw non-documentation public IPv4 literals, random UUIDs in fixtures, and disallowed private artifacts).
- **Test wiring:** Run `node dashboard/scripts/check-test-wiring.cjs` (every test file in the repo must be executed by CI or explicitly exempted with a reason).
- **Compliance route guard:** Avoid `token`, `wallet`, `deposit`, `bankr`, `crypto`, `hermesos`, or `convert` in new API route path segments unless classified in `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts`.
- **CodeQL guards:** Avoid polynomial trailing-slash regexes (`.replace(/\/+$/, "")` — use a linear loop), modulo-biased RNG (`bytes[i] % n` — use `crypto.randomInt`), and untrusted URLs passed directly to `fetch`.
- **Component tests:** `node --test services/hivra-cli/test/cli.test.mjs` (CLI/MCP), `cd apps/desktop/HivraDesktop/src-tauri && cargo test` (Windows/Linux), `cd dashboard && npm run verify:formal` (formal concurrency models).

## Risk-Based Verification

Tests and test harnesses never create hosted accounts, whether run by hand or in CI.

Use enough verification for the risk of the change:

- Scope discretionary tests to the behavior that changed and the callers, dependencies and shared contracts it can affect. Broaden the selection when changing a shared path or when the impact is uncertain. This does not change protected CI checks or required release verification.
- Tiny or local change: run the smallest relevant check. Examples: a focused unit test, lint on the touched file, or a docs/script smoke check.
- Normal change: run the relevant tests plus lint/typecheck and a standalone build check when touching dashboard code.
- Risky or user-facing hot path: run focused hot-path or smoke-contract tests, standalone self-host build verification, and broader verification when practical.

High-risk areas include auth, chat, provisioning, instance lifecycle, gateway/networking, runtime contracts, migrations, secrets, and self-host deployment workflows.

For dashboard changes, `cd dashboard && npm run verify:plan -- --risk <tiny|normal|high>` prints the expected verification level.

## Plain English

This public repo (`hivra-cloud/hivra`) is strictly the Apache-2.0 open-source core and self-host stack. Managed SaaS hosting (`hivra.cloud` and `canary.hermesos.cloud`), commercial marketing/billing/token/ops routes, and `HivraMac` live in private `ashneil12/hivra-cloud`. Small changes get small checks; core changes get stronger checks. End substantive agent handoffs with a short conversational Plain English summary paragraph.
