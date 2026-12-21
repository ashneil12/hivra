# Managed hosting releases

Hivra operates a **two-repository open-core split** with separate decisions for
accepting open-source core code, testing managed hosting on Canary, and serving
managed customers in production:

- **Public open-source core (`ashneil12/hivra`, Apache-2.0):** Standalone
  self-hostable control plane, `self-host/` Docker Compose stack, `@hivra/cli`
  and MCP server, `services/host-connector/`, `dashboard/provisioner/`, and
  `apps/desktop/HivraDesktop/`. Merging here builds open-source release
  artifacts (`ghcr.io/ashneil12/hivra` from `main`) and never deploys managed
  hosting directly.
- **Private managed control plane (`ashneil12/hivra-cloud`, private):** Owns
  managed hosting (`hivra.cloud` and `canary.hermesos.cloud`), commercial
  marketing/billing/ops routes, and managed fleet scripts. Open-source core
  updates sync one-way from `ashneil12/hivra` into `ashneil12/hivra-cloud`.

## Hosting topology and deployment controls

Managed hosting runs on **self-hosted OpenShip** behind **Cloudflare Tunnel**.
Legacy Vercel projects were paused and permanently retired on 2026-12-17. Never
use Vercel CLI commands (`vercel deploy`, `vercel promote`, etc.) from either
repository.

| Repository & branch | Managed deployment effect |
| --- | --- |
| `ashneil12/hivra` (`canary` / `main`) | Open-source core & self-host container builds only; no managed hosting deploy |
| `ashneil12/hivra-cloud` (`canary`) | Explicit OpenShip Canary deployment (`canary.hermesos.cloud`); `autoDeploy` is `false` |
| `ashneil12/hivra-cloud` (`main`) | Explicit owner-approved OpenShip Production release train (`hivra.cloud`) with digest-pinned rollback anchor; `autoDeploy` is `false` |
| Contributor PR / other branch | No managed hosting deployment |

Protected branches require pull requests, current-tree safety checks, and green
CI, and prohibit force pushes and deletion. Merging to GitHub never triggers an
automatic managed deployment; an authorized operator explicitly builds and
deploys a reviewed commit digest to OpenShip and verifies live edge health
(`cf-ray` present, zero `x-vercel-id`, bounded clock skew, and authenticated
smoke checks).

## Test on Canary before promoting to production

Canary (`canary.hermesos.cloud`) is an isolated managed environment fed from
`ashneil12/hivra-cloud`'s `canary` branch with separate database, credentials,
and compute capacity.

- Keep experiments on feature branches and sync reviewed open-source core
  commits one-way from `ashneil12/hivra` into `ashneil12/hivra-cloud`.
- Do not merge private managed-hosting code or history back into public
  `ashneil12/hivra`; `scripts/release/public-tree-hygiene.mjs` enforces a
  fail-closed `private-managed-only-path` fence in CI.
- Deploying code does not apply database migrations automatically. Before
  deploying code that requires a schema change (or enabling a flag that needs
  one), verify the target environment's migration ledger and actual object
  definitions against the exact reviewed revision, including prerequisites
  already on `canary`. A same-name ledger entry at a different timestamp is not
  proof of equivalence.

## Release one exact revision to managed production

1. Review, verify, and merge open-source core changes in `ashneil12/hivra`
   (syncing downstream to `ashneil12/hivra-cloud`) and managed-hosting changes
   into `ashneil12/hivra-cloud`'s `canary` branch.
2. Deploy that exact `canary` commit to OpenShip Canary, verify edge health,
   run automated UI and signed-in Canary checks, and record its commit SHA,
   database migration requirements, feature flags, and rollback image digest.
3. Obtain explicit owner approval for the production release train (except
   verified security/CVE hotfixes branched cleanly off `origin/main` under the
   zero-friction security auto-promote policy).
4. Merge the approved train into `ashneil12/hivra-cloud` `main`, record the
   currently serving OpenShip production image digest as the rollback anchor,
   and deploy that exact `main` commit to OpenShip Production.
5. Verify live edge headers, clock skew, and the affected authenticated user
   workflow on `hivra.cloud`. If it regresses, run the
   [rollback decision](#rollback-decision) checks before rolling back to the
   recorded image digest.

When a change fixes a problem a customer reported, do not tell the customer it
is fixed until `hivra.cloud` serves a revision containing the fix — and, where
the fix touches a box runtime or provisioner component, until the customer's own
box reports the matching version.

A source/tree match is necessary but insufficient: production environment values
can differ from Canary. Check changed configuration and migration compatibility.
Keep the previous container image digest available. An OpenShip image rollback
restores application code in seconds, not database migrations or external side
effects; those require a separately reviewed plan.

## Rollback decision

Before Promote, record the exact fallback deployment and have an authorized
operator verify the target's migration ledger and affected schema. A Git diff
and a synthetic rehearsal cannot establish what is in the target database.
If the release regresses, use these checks before sending traffic or background
work to the fallback:

1. **Stop if the fallback could grant paid access to a trial.** Check active
   card trials against Stripe and the database, and include pending checkouts
   and webhook deliveries or retries. Turning off new trial offers does not
   cancel an existing trial or its events. If any trial or event can reach a
   build that treats `trialing` as paid, or the inventory is unknown, **do not
   switch to that build**. Keep a trial-aware handler or roll forward. Before
   resuming affected writes, reconcile subscription status, quotas, credits and
   sleep policy; verify that replaying a trial event cannot grant paid limits.
2. **Keep compatible database changes in place.** An app rollback does not
   reverse setup claims, provider bundle admissions, or a Stripe charge or
   cancellation. Check open claims, in-flight server creation receipts and
   installed bundles against the fallback; do not resume lifecycle or deletion
   work that cannot distinguish those states.
3. **Do not restore a pre-release snapshot over the live database to undo a
   migration.** It would also discard unrelated writes after the snapshot.
   Prefer a narrowly scoped, reviewed correction. If a restore is unavoidable,
   record the recovery point, preserve subsequent writes and external events
   through a consistent cutover, and restore into an isolated database first.
   Rehearse replay without duplicating side effects; verify that unrelated
   later records survive and billing still agrees with Stripe. If any interval
   is unaccounted for, stop. Require separate owner approval for live recovery.

## Queued database steps

Some database changes break the code that is serving until the new code serves.
They are kept in `dashboard/supabase/_pending_destructive_migrations/`, outside
`dashboard/supabase/migrations/`, so no "apply every pending migration" run
(including the production schema catch-up at the first Promote) can apply one
early. Each is an explicit, ordered step in the Canary release record and in the
Promote packet, applied per environment only after the code it needs serves
there, following the steps in the file's header.

| Queued file | Apply only after | Check before and after |
|---|---|---|
| `hivra_agent_slot_writer_guard.sql` (plan agent limit, migration B) | `*_hivra_agent_slot_limit.sql` is applied and the code that writes Hivra-managed agents through `insert_hivra_managed_agent` and `reserve_hivra_launch_model_request_v3` is serving on that environment | Launch smoke test; start and restart of an existing agent, including one in `error` (the file's header lists every status writer it was audited against) |

Where each queued step stands:

- `hivra_agent_slot_writer_guard.sql`: **Canary** applied 2026-09-25 from this
  folder as ledger version `20260925151500_hivra_agent_slot_writer_guard`.
  Before the apply, a launch and a restart passed on the served revision; after
  it, a launch, stop and start, restart, and Start of a Hivra-managed Ubuntu
  Desktop in `error` that kept its computer (answered `provisioning`) passed,
  with no refusal logged. **Production** is pending:
  apply the same file with the same version only after the owner's Promote,
  never in the schema catch-up before it. The file stays here until then.
  As of 2026-10-29 production serves the slot-lock code (main `bd02b283`,
  promoted by the owner) and has migration A; migration B still waits for a
  launch smoke test on production before and after it.

## Provisioner releases in flight

A provisioner release (`dashboard/provisioner/VERSION`, its sealed manifest and
its digest-bound admission migration) is sealed on the bundle it was built on.
When two open pull requests each carry one, whichever merges second is sealed
again on top of the other, at a number after it, before it merges; the one that
merged first keeps its number. A lower number is never shipped after a higher
one: hosts install the newest sealed bundle and a runtime update moves a
computer to it, so an older-numbered bundle released later would take back what
the higher release shipped.

An owner's runtime update needs the host's bundle for that deployment's channel
to be exactly the version the deployment ships. With
`HIVRA_MANAGED_BUNDLE_SYNC_ENABLED=true`, the `sync-managed-provisioner-bundles`
cron (every 10 minutes) brings managed hosts up to it, one host per run, busiest
host first, through the same identity-checked, preserving, rolled-back sync as
`POST /api/ops/hivra/provisioner-bundle`. It only upgrades an existing bundle
directory: it never prepares a new host and never replaces a newer bundle, and
it reports those hosts and failed syncs to the ops feed. Off by default; with
it off, every host still needs that operator route after each release.
`?dryRun=1` reports which hosts are behind without changing any.

Before booking a Canary fixture that needs an unchanged installed bundle, an
authorized operator can record the exact host, installed version and expiry in
`hivra_canary_bundle_sync_holds`. The table is empty by default. Automatic
Canary sync checks it immediately before applying each bundle; a read failure
blocks the automatic apply. A matching unexpired hold skips that host, including
when its installed version cannot be read. A different known installed version
is outside that hold. Verify any pending sync has settled before using the
fixture, and do not use the manual operator route during the hold unless you
intend to override it. Manual sync and the default channel are unchanged.

Last pair: #124 (persistent sessions, 2026.09.24.2) merged first, so the
attach release (`claude/agent-computer`) is sealed again as 2026.09.24.3 on top
of it. Had the attach release merged first, #124 would have become 2026.09.24.4.
#130, which also used migration version `20260924220000`, moved to
`20260924231500` before it merged.

## Feature acceptance

A contributor may propose a new adapter or optional capability without it becoming
part of managed hosting. Require explicit configuration, safe defaults, disabled-path
coverage, tenant authorization, and resource/cost limits before enabling it for
managed users. Decline features that cannot be isolated safely or maintained.
This is a contribution/release policy, not a claim that a universal feature-flag
system exists or that every current integration has been audited.

## CI and live credentials

- Actions use commit-pinned dependencies and read-only repository tokens. Checkout
  credentials must not persist while contributor-controlled code is executed.
- Every external contributor's workflow run needs approval. This controls execution
  and cost, not the safety of the contributed code.
- Do not use `pull_request_target` or privileged `workflow_run` jobs to execute
  untrusted PR code. Do not put hosting credentials in repository-level secrets.
- Pull request titles, descriptions and comments are public, and GitHub keeps
  their edit history. Before posting one, run it through
  `node scripts/release/public-tree-hygiene.mjs --text-file -` and keep live host
  names, storage box addresses, wallet addresses, database project references and
  customer ids out of it. CI scans the files of a pull request with the same
  rules. It does not read the text of the pull request, so this step is manual.
- To run the same tree scan before every local commit, enable the hook once per clone:
  `git config core.hooksPath .githooks`. CI runs the scan regardless of the hook.
- Live Instance Smoke is manual-only, runs only from `main` and uses the `managed-live-smoke`
  environment. That environment permits only main, requires owner approval, and
  disallows administrator bypass. Put any future smoke credentials there, scoped
  to a disposable test identity; no live secrets are required for ordinary PR CI.
- A maintainer can approve their own live-smoke run in this solo-maintainer setup.
  That is an explicit operational approval, not independent code review.

## Check for configuration drift

Repository settings that automated checks do not read, such as Dependabot and
code scanning, are listed in
[the repository settings checklist](REPO-SETTINGS-CHECKLIST.md). Managed
OpenShip container status, active digests, NTP bounds, and Cloudflare edge
headers are audited from private `ashneil12/hivra-cloud`.
