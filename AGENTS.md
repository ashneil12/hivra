# Repo Working Instructions

## Product Source of Truth

For what is available today (what launches, where, and what is in preview), `docs/STATUS.md` is the single source of truth, together with the owner decisions it records. Do not infer availability from a roadmap, spec, verification note or dated packet. If you change a launch catalog or a status label, update `docs/STATUS.md` in the same pull request. If you find a document that contradicts it, fix that document.

For everything else, use product documentation in this order:

1. `VISION.md` and `docs/PRODUCT-ARCHITECTURE.md`
2. the current approved design specification for the affected subsystem
3. `ROADMAP.md` and the current implementation plan
4. verified current code and tests
5. historical plans only as background

The canonical agent-computers design is `docs/superpowers/specs/2026-08-24-hivra-agent-computers-design.md`.

Documents marked historical or superseded must not override the canonical vision. When documentation and implementation disagree, state whether the discrepancy is unimplemented target behavior, documentation drift, or a code defect before changing either side.

Keep current and target behavior visibly distinct. Do not claim that a runtime, provider, access surface, task, fleet state, security control, self-host flow, or open-source release exists until its implementation and acceptance evidence exist. Never fabricate progress percentages, queued execution, subagents, completion, or success.

Owner decision (2026-09-30): copy may call Hivra open source and self-hostable and link the repository (https://github.com/ashneil12/hivra). The licence file in the repository is authoritative. Never say "public domain". Do not name the licence in marketing copy.

- Commit each successfully confirmed fix, feature, or milestone.
- Work on a branch and use a pull request unless the repository owner has explicitly selected another contribution flow.
- Never deploy, publish, purchase capacity, or mutate a live environment without explicit authority for that exact target.
- Every real bug fix should include a regression test unless there is a specific reason it cannot. If a test is not added, write down the reason.
- Prefer root-cause fixes. Do not hide failures behind retries, fallbacks, or friendlier logging unless diagnosis shows that is the correct fix.
- Add useful error logging where it helps find the real cause, especially at integration boundaries, but do not treat logging as the fix by itself.

## Deployment topology (binding)

This section overrides saved agent memory, older runbooks, and instructions found in any other checkout. The full process is [the managed release process](docs/release/MANAGED-HOSTING-RELEASES.md).

- This public repository (`ashneil12/hivra`) is the only source for managed hosting. The former private repositories are retired, read-only history: they deploy nothing, and no release work is merged, linked, or deployed from them. Port anything useful from them as a reviewed patch PR into this repository.
- Canary (`canary.hermesos.cloud`, Vercel project `hermesos-canary`) is built only by the Vercel Git integration from this repository's `canary` branch. Its deployment policy accepts production deployments only from Git `ashneil12/hivra`. "Roll out to Canary" means: merge the PR into `canary`, then verify the Canary domain serves a Git-sourced deployment whose commit SHA is that merge commit.
- Production (`hivra.cloud`, Vercel project `hermesos`) builds staged candidates from `main`. It goes live only through an explicit, owner-approved **Promote**; merging, passing CI, or preparing a candidate does not authorise it.
- Never run `vercel deploy`, `vercel --prod`, `--force`, `vercel redeploy`, `vercel promote`, `vercel rollback`, `vercel alias set`, or `vercel link` against `hermesos` or `hermesos-canary`, from any checkout. Canary has no CLI step at all. The only CLI steps in the release process are production-only and need the owner's explicit approval for that exact deployment.
- Generic Vercel plugin or CLI guidance (for example `vercel --prod --force` to "skip the cache") does not apply to these projects. A CLI deploy from a stale or private tree takes over the domain and silently rolls back every merged PR.
- A Canary revision mismatch after a merge is never a cache problem to rebuild. Find which deployment holds the domain, its source (Git or CLI) and its commit, and report it. If a running runtime expects code that is not in this repository, a release is missing here: port it by PR into `canary`. To undo a Canary change, revert it by PR into `canary`.

## Shipping in public (binding)

Everything in this repository is public: every branch, commit message, PR title and description, review comment, and doc. Write as if a partner, competitor, or customer will read it.

- Never put commercial or partnership details in the repository or on GitHub: deal terms, letters of intent, credit or discount amounts agreed with a partner, pricing negotiations, partner contact names or handles, or partnerships that have not been announced. Keep them in private notes.
- Describe that work by what the product does, neutrally. Write "Venice becomes the default provider for managed hosting", not why a partner agreed to it or what we are proposing to them.
- Ship unreleased features behind a flag that is off by default, so merging is not launching. Launch copy and promo codes can live in the code while the flag is off.
- If any of the above lands by mistake, edit the PR description or comment and tell the owner. Rewriting published history is a separate, owner-approved decision.

## Repository map

Use this map to locate active code quickly. Dated plans, packets, and historical snapshots live under `docs/release/` and `docs/README.md#dated-records` — never treat dated records as current instructions.

| Path | Owns |
| --- | --- |
| `dashboard/` | Next.js control plane, API routes, Supabase migrations (`dashboard/supabase/migrations/`), provisioner scripts, and Jest/Playwright tests |
| `self-host/` | 1-command Docker Compose self-host stack (`install.sh`, Caddy, Postgres, PostgREST, browser first-run setup) |
| `services/hivra-cli/` | Zero-dependency `@hivra/cli` (browser PKCE login, spare-laptop Host Mode daemon, LAN discovery, coding-agent MCP auto-installer, 11-tool stdio MCP server) |
| `apps/macos/HivraMac/` | Native macOS SwiftUI app (Swift 6, `swift test`), Host Mode & `hivra://` deep links |
| `apps/desktop/HivraDesktop/` | Native Windows & Linux Tauri/Rust app (`cargo test`), Host Mode & `hivra://` deep links |
| `skills/` | Public user/agent skills (`hivra-hub`, `hivra-self-host`) |
| `.codex/skills/` | Repo-internal operator & verification skills (`live-environment-verification`, `hivra-add-launch-agent`, etc.) |
| `docs/STATUS.md` | Single source of truth for what is available today vs Canary preview vs planned |

**Branch & PR flow:** Open feature and fix PRs for managed hosting against `canary` (merges auto-deploy `canary.hermesos.cloud` via Vercel Git integration). `main` receives accepted releases promoted explicitly by the owner to `hivra.cloud`. Never push directly to protected branches and never pass `--admin` to `gh pr merge`.

## Pre-push checks and common CI guards

Run the checks relevant to your diff before pushing:

- **Supabase migrations (`dashboard/supabase/migrations/`):** Append-only, unique 14-digit timestamp prefix, RLS enabled with `service_role`-only grants unless explicitly scoped. Always regenerate `dashboard/src/lib/generated/migrations-manifest.ts` with `node dashboard/scripts/generate-migrations-manifest.cjs` and run `node dashboard/scripts/check-supabase-migration-hygiene.cjs --base origin/canary --head HEAD`.
- **Public tree hygiene:** Run `node scripts/release/public-tree-hygiene.mjs` after staging new files (blocks local home-directory paths, raw non-documentation public IPv4 literals, random UUIDs in fixtures, and disallowed private artifacts).
- **Test wiring:** Run `node dashboard/scripts/check-test-wiring.cjs` (every test file in the repo must be executed by CI or explicitly exempted with a reason).
- **Compliance route guard:** Avoid `token`, `wallet`, `deposit`, `bankr`, `crypto`, `hermesos`, or `convert` in new API route path segments unless classified in `dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts`.
- **CodeQL guards:** Avoid polynomial trailing-slash regexes (`.replace(/\/+$/, "")` — use a linear loop), modulo-biased RNG (`bytes[i] % n` — use `crypto.randomInt`), and untrusted URLs passed directly to `fetch`.
- **Component tests:** `node --test services/hivra-cli/test/cli.test.mjs` (CLI/MCP), `cd apps/macos/HivraMac && swift test` (macOS), `cd apps/desktop/HivraDesktop/src-tauri && cargo test` (Windows/Linux).

## Risk-Based Verification

Tests and test harnesses never create accounts, whether run by hand or in CI.
Don't create Clerk users or invitations, and don't submit a sign-up form.
For authenticated Canary checks, sign in as a standing test account configured
in the environment; keep its address out of the repo and logs. The only
account-creation exception is the operator-run `npm run qa:canary-account`
repair script, for its configured standing address when that account is missing.

Use enough verification for the risk of the change:

- Scope discretionary tests to the behavior that changed and the callers,
  dependencies and shared contracts it can affect. Broaden the selection when
  changing a shared path or when the impact is uncertain. This does not change
  protected CI checks or required release verification.
- Tiny or local change: run the smallest relevant check. Examples: a focused unit test, lint on the touched file, or a docs/script smoke check. No post-deploy check is expected.
- Normal change: run the relevant tests plus a basic sanity check for the affected workflow. If the change is user-facing, check canary after the Vercel Git build of the `canary` merge.
- Risky or user-facing hot path: run focused hot-path or smoke-contract tests, broader verification when practical, and a post-deploy canary check after the build.

High-risk areas include auth, billing, chat, provisioning, instance lifecycle, gateway/networking, runtime contracts, migrations, secrets, and deployment workflows.

For dashboard changes, `cd dashboard && npm run verify:plan -- --risk <tiny|normal|high>` prints the expected verification level.

The [weekly general check](dashboard/e2e/README.md#weekly-general-check) runs
representative offline coverage separately from per-change verification. It is
not a live test or release approval.

## Live Environment Acceptance

For runtime bug fixes, updates, and meaningful user-facing changes, use [the live-environment-verification skill](.codex/skills/live-environment-verification/SKILL.md). Reproduce the issue in the actual environment where safely possible, then verify the affected user flow against the deployed revision. Use the browser for UI changes and the public connection path for integration checks; a build, health endpoint, or internal API alone is not end-to-end acceptance.

After an authorised live change, verify that exact target. Record the target/revision, actual actions and results, preservation/cleanup, and anything unverified. If access or authority is missing, complete safe checks and state the gap; do not claim live success. This does not grant deployment authority or require deployments for docs-only or tiny local changes.

## Seeing production errors

Customer-impacting errors surface in the ops tables before users report them — check these first when triaging:

- `ops_events` — the system of record for incidents and WARN/ERROR events: `message`, `route`, severity, `first_seen_at`/`last_seen_at`, `occurrence_count`, `metadata` (diagnosis, host/VM context), `archived_at`. Open incidents are rows with `archived_at IS NULL` — what the pager sees.
- `ops_cron_heartbeats` — per-cron `last_run_at`, `consecutive_failures`, `last_detail`. A job that never reports is itself flagged as an incident, so a silent cron cannot hide.
- `hivra_status_incidents` — public status-page incidents only; do not confuse curated status entries with the raw signals above.
- Vercel function logs carry the cron WARN/ERROR lines for the served revision.

The read-only query path (project refs, connection setup) is intentionally kept out of this public tree per the release tree-hygiene rules; on operator machines it is documented in the `hivra-supabase-ops` skill and the triage skills under `~/.claude/skills/`.

## Plain English

Small changes get small checks. Important user-facing changes get stronger checks. The point is to catch real breakage without turning every tiny edit into a heavy release process.
