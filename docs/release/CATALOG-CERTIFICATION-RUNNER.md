# Continuous catalog certification runner

This runner closes the loop between catalog curation and customer truth:

1. the catalog curator proposes new open-source agents and apps in PRs to
   `canary`;
2. the certifier serially launches catalog entries on the exact public Canary
   revision customers are being served;
3. every launch ends with verified teardown and leaves the standing account intact;
4. a separate cheap-agent remediation worker picks up actionable product
   failures and tries to repair them in a bounded PR;
5. the certifier retries after Canary, the manifest, or the provisioner
   changes, so a fix is believed only after a new live pass.

The runner never promotes to production, never mutates Vercel or Supabase
configuration, and never uses production secrets. It signs into a dedicated
standing Clerk test account and creates only paid Canary computers. The ordinary
launch sweep also signs into a standing account. Neither runner creates a Clerk
user or invitation.

## Components

The implementation lives in `dashboard/scripts/catalog-certification/`:

- `served-canary-revision.mjs` — uses scoped Vercel REST GETs to prove which
  READY Git-sourced deployment holds `canary.hermesos.cloud`, then validates
  the configured Canary project, public repo, branch and exact commit SHA.
- `canary-test-env.mjs` — reads the Canary project's production-scoped test
  env through the Vercel v8 API after rechecking the alias binding. It
  passes only the two Supabase settings to the fixed launch-sweep command;
  it does not pass through the Vercel credential. Standing sign-in doesn't
  need a Clerk key. Values aren't written to an env file or printed in logs.
- `certification-plan.mjs` — chooses one due target. New entries come first,
  with the runtime pilot matrix first of all. Passed entries are recertified
  when the manifest or provisioner changes and otherwise on a periodic
  revalidation cadence. Failures back off instead of hot-looping paid VMs.
- `run-once.sh` — checks out the exact served commit in a dedicated worktree,
  installs lockfile dependencies when they change, runs one-target launch
  sweep in standing-account mode, and appends sanitized evidence to the local
  ledger. The sweep checks that the account is empty before launch and verifies
  there are no remaining computers afterward.
- `run-continuous.sh` — keeps `run-once.sh` alive with idle/error backoff.
- `catalog-remediation.mjs` — dedupes actionable product failures by target
  and manifest fingerprint, skipping targets with open fix branches or recent
  attempts.
- `run-fixer-once.sh` / `run-fixer-continuous.sh` — start one bounded Codex
  remediation pass using `.devin/skills/catalog-certification-fixer/SKILL.md`.
  The default model is `gpt-reserve` with low reasoning; override with
  `REMEDIATION_MODEL` only deliberately.
- `install-macos-runner.sh` — copies the runner scripts into the operator
  state directory and installs the two LaunchAgents.

New upstreams enter through `dashboard/scripts/catalog-curator/run-loop.sh`.
It requires an explicit `--dry-run` or `--reserve`; it no longer launches a
coding agent, resets a worktree, reconciles PRs or merges. Start with the
[launch integration skill](../../.codex/skills/hivra-add-launch-agent/SKILL.md).
An intake reservation holds one expansion lane and carries no live authority.
The certifier continues to select among already registered, served targets;
it neither consumes the intake inbox nor provisions a candidate from a PR.

## Operator state

By default both loops use:

- repository object store: `~/Projects/Hivra-public-canary`
- certification checkout: `~/Worktrees/hivra/catalog-certification-runner`
- fixer checkout: `~/Worktrees/hivra/catalog-fixer`
- state: `~/.local/state/hivra-catalog-certification`

Important state files:

- `certification-ledger.jsonl` — sanitized certification decisions. It omits
  account ids, agent ids, emails and secrets.
- `remediation-ledger.jsonl` — remediation attempts and dedupe state.
- `results/<runId>/` — raw sweep JSON, screenshots and runner log
  for local operator diagnosis.
- `remediation/` — sanitized fixer input evidence and cheap-agent logs.

These files are local operator evidence. Do not paste raw ids, local paths,
emails or secret-shaped strings into public git or GitHub output.

## Publishing launch certification

The public chooser's **Verified** tier and `/agents#verified-catalog` use the reviewed snapshot in
`dashboard/src/lib/hivra/catalog-manifests/certification-allowlist.json`.
The global `NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG=1` switch unlocks all registered entries in two tiers:
**Verified** (entries whose current manifest hash matches a pass on a seal still admitted by the
Canary launch policy) and **Community Catalog** (the remaining locally-verified OSI open-source entries,
offered click-to-try without per-app Canary live certification). Unpinned entries may retain a Verified pass on the admitted
predecessor; digest-pinned entries require the exact pin-capable seal. Each
certificate retains its original provisioner version.

The continuous certifier can continue launching uncertified Community Catalog entries to promote them into `certification-allowlist.json`.

Configure `HIVRA_CATALOG_CERTIFIER_OWNER_ID` server-side in the Canary project
with the Clerk user ID of the existing dedicated standing account for
the live-verification certifier lane. Only that signed-in account on canonical Git Canary
runs certification sweeps to promote uncertified Community Catalog entries into the Verified allowlist. Do not set the
variable on production or commit the account ID.

After passes or product regressions, generate a proposed snapshot from the
current release checkout and the operator ledger:

```bash
node dashboard/scripts/catalog-certification/export-allowlist.mjs dashboard \
  "$HOME/.local/state/hivra-catalog-certification/certification-ledger.jsonl" \
  > /tmp/hivra-certification-allowlist.json
```

Review the sanitized output and submit the snapshot and status change as a
PR. An infrastructure retry does not erase a clean pass for unchanged
inputs; a later product failure for those inputs removes it on refresh.
The export never changes a project setting or promotes a deployment.

## Required operator configuration

The LaunchAgents need only non-secret configuration:

- `HIVRA_CANARY_VERCEL_PROJECT_ID` — the Canary Vercel project id
- `HIVRA_VERCEL_SCOPE` — the Vercel team slug or team ID used for every REST read

The machine must already have:

- macOS with launchd, Node 22, npm, Git, Docker for curator verification;
- Vercel API read access to the Canary alias and project environment through
  `HIVRA_VERCEL_TOKEN` or the existing owner-only local Vercel auth file.
  The runner doesn't invoke the Vercel CLI;
- `gh` signed in for the public repository;
- `codex` signed in through ChatGPT for the cheap remediation/curator agent;
- Playwright Chromium (`run-once.sh` installs/validates it after dependency
  installation).

The Vercel project id and scope are configuration, not credentials. Supabase
credentials are fetched process-locally at runtime and are never in the plist.

Use the operator-configured standing `+clerk_test` certification account on
Canary. If it's not available, stop instead of signing up.
Do not use the shared QA account or use the certification account for other
tests. Put only the dedicated address in `$CERT_STATE/certification-account-email`
(under the default state directory when `CERT_STATE` is unset), owned by the
runner with mode `0600`. Keep the address out of the plist and repository. The
runner never resets the plan or creates a missing account.

## Install or refresh the 24/7 runners

From a checkout that contains this commit:

```bash
dashboard/scripts/catalog-certification/install-macos-runner.sh \
  --project-id <canary-vercel-project-id> \
  --scope <vercel-team-scope>
```

This installs and starts:

- `cloud.hivra.catalog-certifier` — continuous serial live certification
- `cloud.hivra.catalog-fixer` — continuous cheap-agent remediation

To refresh files without starting either worker, pass `--no-start`. The new
certifier refuses to launch against an older Canary revision that doesn't
contain the standing-account harness.

The installer copies scripts into `~/.local/state/hivra-catalog-certification/bin`
so the running shell files are not overwritten when the certification worktree
moves to a newer exact Canary commit. Re-run the installer after changes to the
runner scripts merge into `canary`.

Useful checks:

```bash
launchctl print gui/$(id -u)/cloud.hivra.catalog-certifier | head
launchctl print gui/$(id -u)/cloud.hivra.catalog-fixer | head
tail -f ~/.local/state/hivra-catalog-certification/logs/certifier-launchd.out.log
tail -f ~/.local/state/hivra-catalog-certification/logs/fixer-launchd.out.log
```

## Manual bounded operation

Check exact deployment and test-env access without starting a browser:

```bash
HIVRA_CANARY_VERCEL_PROJECT_ID=<id> HIVRA_VERCEL_SCOPE=<scope> \
  dashboard/scripts/catalog-certification/run-once.sh --verify-only
```

Run one certification target selection and launch without starting the loop.
For an approved bounded trial, add `--target <catalog-slug>`; it must be in
the exact served registry, and the serial lock and cleanup guards still apply:

```bash
HIVRA_CANARY_VERCEL_PROJECT_ID=<id> HIVRA_VERCEL_SCOPE=<scope> \
  dashboard/scripts/catalog-certification/run-once.sh
```

Exit `75` means no entry is currently due. Exit `1` means the target failed;
inspect the run directory. Exit `2` means runner infrastructure or revision
evidence failed before a fair test. Exit `76` means the standing tenant did not
pass preflight; the continuous runner backs off for an hour by default instead
of rotating rapidly through the catalog. Exit `77` means the runner cannot
verify teardown. The local `TEARDOWN_REVIEW_REQUIRED` marker blocks future
runs, including after restart. Inspect the recorded run, verify that its
resources are gone and the standing tenant is intact and empty, then remove
the marker. Never bypass the account-empty check.

Run one remediation attempt manually:

```bash
dashboard/scripts/catalog-certification/run-fixer-once.sh
```

The remediation worker is not allowed to run live sweeps or mutate live
configuration. Its output contract is a bounded PR, a blocker, or a failed
attempt with backoff. The certifier alone decides whether the fix worked.

## Safety invariants

- one certification launch at a time;
- one remediation agent at a time;
- exact public served Canary SHA recorded in every result;
- audit emails stay `+clerk_test` on reserved example domains;
- the sweep verifies teardown through the product and Canary agent records
  without deleting the standing account;
- a nonempty certification account blocks the next launch; investigate pending
  work or leaked resources before intervening, and verify cleanup before removing
  any stale certification lock;
- a passed sweep is invalidated if revision evidence mismatches or teardown
  leaves agents/instances behind;
- no automatic production promotion, ever.
