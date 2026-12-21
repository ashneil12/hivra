# Upstream repositories

Every outside repository Hivra installs, takes code from, or learned from is
listed in [`upstreams.json`](upstreams.json). The list is checked once a week.

```sh
node scripts/upstreams/check-upstreams.mjs           # what moved since the last check
node scripts/upstreams/check-upstreams.mjs --write   # record this week's state
node --test scripts/upstreams/check-upstreams.test.mjs
```

The check uses `git ls-remote` only: no token, no clone, no upstream code runs.
It reports new commits, new stable releases (pre-releases are ignored) and pins
that are behind. Deciding what to take is a person's (or an agent's) job; the
script only says where to look.

## Roles

| Role | Meaning | What "taking an update" means |
| --- | --- | --- |
| `agent-runtime` | Agents Hivra installs from their official upstream | Nothing to bump: a launch installs upstream's newest release and owners update their own agents (Update button or the agent's own command). Look only for breaking changes to how Hivra installs, starts or reads the agent. |
| `ported-code` | Code adapted into this repository | Re-port the changed upstream files, keep the attribution line. |
| `library` | Packages Hivra depends on directly | Bump the package version. |
| `desktop-stack` | Desktop computer pieces (Omarchy, streaming) | Re-pin after a test on a staging computer. |
| `skills` | Skill text copied into the curated list | Check that skill's own licence, then copy. |
| `inspiration` | Projects we studied for a design | Read what changed; nothing to merge. |

## Rules

- Install from the official upstream, never from a Hivra fork.
- Check the licence every time. A repository that moves to a non-commercial or
  source-available licence is dropped or held at its last open release.
- New behaviour from an upstream ships behind a switch that is off by default.

## Not used

| Project | Why |
| --- | --- |
| Nightly Labs OpenBot | PolyForm Noncommercial since 0.1.12. Hivra runs CopilotKit OpenBot (MIT) instead. |
| beam-cloud/beta9 | AGPL. Ideas only: lazy image mounts that stream blocks on first read, for fast wakes. No code taken. |
| reliant-labs/reliant | BSL. Ideas only: the owner picks the idle time before a computer sleeps. No code taken. |
| julianosig/easi.run | AGPL. Ideas only: a per-agent browser the owner can take over for a login or captcha, then hand back. No code taken. |

## Finds of 2026-11-12

Projects from a scan of competitors and open-source tools. The MIT and Apache ones
are now in `upstreams.json` as `inspiration`, so the weekly check watches them.

| Project | Taken | Why |
| --- | --- | --- |
| Self-hosted managed agents (Anthropic and Google) | A guide on the blog | Both vendors' workers run on any Linux machine that stays on. The guide says they have not yet been run on a real Hivra computer. |
| huntaway (MIT) | Passed to the sleep/wake work | Per-harness idle detection and runaway-process killing fit the sleep observer. |
| Rakazo (Apache-2.0) | Watched | A catalog candidate (always-on bots with their own computer, Docker quick start). Not offered yet. |
| Rowboat (Apache-2.0) | Watched | Competitor that hosts Hermes and OpenClaw or connects agents elsewhere. |
| muster, Muxflow (MIT) | Watched | Phone alerts when an agent needs you and pasting screenshots into remote sessions. Hivra's Needs-you inbox covers the first; the second is a chat attachment idea. |
| safeagents (Apache-2.0) | Watched | A tool-call checking proxy owners could install themselves. Not wired in. |

## Check of 2026-12-21

Covers 15 to 21 December. No move to a non-commercial or source-available
licence: every flagged repository still carries an open licence (read from each
repository's licence file). One change: TulipFarm/spawnbox moved from
Apache-2.0 to MIT on 20 December, which is also permissive, so `upstreams.json`
now records MIT. It is inspiration only; no code was taken.

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | Upstream main is still at 09d0443, the commit merged on 12 November; nothing to merge into MonoCode Hub. |
| NousResearch/hermes-agent | latest (installer) | v1.0.4 to v1.0.8 (19 Dec) | Nothing to bump: new launches get it and owners get it with `hermes update`. Roll-up patches (v1.0.8 alone is 416 PRs; curated notes come with v1.1.0): approval rules and a preapproved-only chat mode, shared projects across agents, faster streaming and session search, and a Webapp fix for loading the workspace on nested gateway URLs, which is the shape of Hivra's /hermes path. The open item from last week stands: the Feishu plugin on a fresh 1.0 computer still needs a live test. |
| anthropics/claude-code | newest at launch; gVisor terminal image 2.1.332 | 2.1.353 | Nothing to do for launches. Checked one change against Hivra: with `ANTHROPIC_AUTH_TOKEN` and a custom `ANTHROPIC_BASE_URL`, Claude Code no longer sends `x-api-key`. Hivra's managed Claude Code settings use exactly that pair, but the managed Anthropic route already accepts the Bearer header, so managed Claude Code keeps working. Bump the gVisor terminal image to 2.1.353 with the next provisioner release. |
| openai/codex | newest at launch | 0.179.0 | Nothing to bump. Retrying a sandboxed command without the sandbox now needs its own approval, and read-only sandboxes stay read-only through symlinks; both only tighten what restricted agents can do. |
| openclaw/openclaw | newest at launch | 2026.12.16 | Nothing to do. Installer and Gateway update fixes, Gateway memory sized to the container's limit on new Linux installs, and a dashboard origin fix for Docker port mapping. Nothing Hivra sets (`gateway.controlUi.basePath`, model defaults) changes. |
| CopilotKit/openbot | latest image | v1.3.1 | Keep `latest`. 1.3.0 adds two additive migrations built without locking, keeps model reasoning in object storage only where one is set up (Hivra sets none, so nothing changes), and caches the Intelligence check across crash restarts. 1.3.1 moves the server image to Node 24.24.0 with security fixes. |
| nuphos/nuphos | latest image | runtime 0.1.114, backend 0.198.1 | Fine as is. Fixes a working local Claude agent being shown as signed out; desktop now requires Claude Code 2.1.326 or newer, which new launches already exceed. |
| browser-use/bux | f17c1b3 | no new commits since 740a356 | Unchanged: bump the pin to 740a356 with the next provisioner release. |
| aaronjmars/aeon | newest commit | more commits | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | main moved | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | ongoing work | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | main moved | Keep the patch; rebase still waits on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | main moved | Nothing for Hivra computers. The 4.6 bootloader still wants a fresh desktop computer test. |
| selkies-project/selkies | image digest | main moved | Leave the pinned digest. |
| LizardByte/Sunshine | latest | v2026.1221.45642 | Leave. GitHub marks it a pre-release (the checker cannot tell from the tag alone). Same web UI rewrite and Linux portal capture fallback as before. |
| coreyhaines31/marketingskills | attribution only | v2.14.64 | Nothing to do; no longer shipped. |
| BankrBot/skills | copied skill text | more commits | Hold. Still no root licence. |
| Inspiration projects | designs only | various (Firecracker v1.19.0, gVisor, substrate, e2b runtime, Rakazo, Rowboat, ACP schema 1.39.0) | Nothing to merge. honcho stays AGPL-3.0, ideas only; langfuse keeps its MIT core. |

Nothing was taken into the product this week. The pin bumps (gVisor Claude
terminal image to 2.1.353, bux to 740a356) sit under `dashboard/provisioner/`
and wait for the next provisioner release.

## Check of 2026-12-14

Covers 8 to 14 December. No licence changes: every flagged repository still
carries the licence recorded in `upstreams.json` (read from each repository's
licence file). The big news is Hermes 1.0.

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | Upstream main is still at the commit merged on 12 November; nothing to merge into MonoCode Hub. |
| NousResearch/hermes-agent | latest (installer) | v1.0.0 (8 Dec) to v1.0.3 (12 Dec) | Nothing to bump: new launches get 1.0 and owners get it with `hermes update`. Hivra's non-interactive install is unchanged (start-at-login applies to interactive installs only). Things to re-check on an updated computer: (1) Feishu/Lark is now a plugin; homes that already used it get it installed automatically, but a new home needs `hermes plugins install feishu`, and Hivra's Feishu connection only writes `FEISHU_APP_ID`/`FEISHU_APP_SECRET`, so connecting Feishu on a fresh 1.0 computer may do nothing until the plugin is installed. (2) Dashboard and `hermes serve` chats now run in the profile's gateway unless `dashboard.sessions: legacy`; Hivra installs the gateway, so /hermes should keep working, but the launch sweep should confirm. (3) Generic webhooks must send `X-Webhook-Signature-V2`; Hivra sends none. |
| anthropics/claude-code | newest at launch; gVisor terminal image 2.1.332 | 2.1.346 | Nothing to do for launches. Bump the gVisor terminal image to 2.1.346 with the next provisioner release. Breaking items are in Claude Code's own sandbox (system `bwrap`/`socat` on Linux, its own program read-only) and the self-hosted runner, neither of which the terminal image uses. |
| openai/codex | newest at launch | 0.177.4 | Nothing to bump; no release notes beyond the binaries. |
| openclaw/openclaw | newest at launch | 2026.12.11 (2026.12.12 in beta) | Nothing to do. 2026.12.9 removes the old compaction settings (`openclaw doctor --fix` migrates them); Hivra sets none. Plain "stop" in chat no longer interrupts a run (use `/stop`) from 2026.12.12. |
| CopilotKit/openbot | latest image | v1.2.22 | Keep `latest`. Destructive actions now ask first, crash-looping self-hosted servers back off, server moves to Bun 1.4.5 with lower memory use. Nothing Hivra sets changes. |
| nuphos/nuphos | latest image | runtime 0.1.107 | Fine as is. Bundles Codex 0.177.4; no new required settings. |
| browser-use/bux | f17c1b3 | no new commits since 740a356 | Unchanged: bump the pin to 740a356 with the next provisioner release. |
| aaronjmars/aeon | newest commit | more commits | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | main moved | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | ongoing work | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | main moved | Keep the patch; rebase still waits on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | Omarchy 4.6.1 (fixes after 4.6.0, kernel 7.3.6, reproducible ISOs, NVIDIA and Chromium fixes) | Nothing for Hivra computers now. The 4.6 bootloader change still wants a fresh desktop computer test before relying on it. |
| selkies-project/selkies | image digest | main moved | Leave the pinned digest. |
| LizardByte/Sunshine | latest | pre-release v2026.1214.917 (web UI rewrite, Linux portal capture fallback) | Leave until a stable release. |
| coreyhaines31/marketingskills | attribution only | v2.14.59 | Nothing to do; no longer shipped. |
| BankrBot/skills | copied skill text | more commits | Hold. Still no root licence. |
| Inspiration projects | designs only | various (gVisor, Firecracker, substrate, Rakazo, Rowboat, ACP schema 1.38 busy) | Nothing to merge. honcho stays AGPL-3.0, ideas only; langfuse keeps its MIT core with separately licensed enterprise folders. |

Nothing was taken into the product this week. The pin bumps (gVisor Claude
terminal image to 2.1.346, bux to 740a356) sit under `dashboard/provisioner/`
and wait for the next provisioner release. The Hermes 1.0 Feishu change needs a
live test on a fresh computer before any fix.

## Check of 2026-12-07

Covers 2 to 7 December. No licence changes: every flagged repository still
carries the licence recorded in `upstreams.json` (read from each repository's
licence file). Claude Code, Codex and OpenClaw no longer have a Hivra pin: a
launch installs the newest release, so for them only breaking changes matter.
The pins left are the gVisor Claude terminal image (Claude Code 2.1.332) and
bux.

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | Upstream main is still at the commit merged on 12 November; nothing to merge into MonoCode Hub. |
| anthropics/claude-code | newest at launch; gVisor terminal image 2.1.332 | 2.1.337 | Nothing to do for launches. Bump the gVisor terminal image to 2.1.337 with the next provisioner release. 2.1.337 fixes launches stopping when `--allowedTools` or `--tools` holds an old tool name or a bare `*` (a 2.1.333 regression), plus `/plugin install <git address>` and many fixes. No breaking changes. |
| openai/codex | newest at launch | 0.174.0 | Nothing to bump. `codex exec` now honours configured approvals and declines requests that need interactive approval. Hivra's chat server passes `--sandbox read-only` or `workspace-write` for restricted agents, so re-check a restricted Codex turn on an updated computer. |
| openclaw/openclaw | newest at launch | 2026.12.4 | Nothing to do. Bundles Codex app-server 0.174.0; Linux reinstalls keep the installed Gateway port; updates from 2026.9.9 finish even with the state database open. Nothing Hivra sets changes. |
| NousResearch/hermes-agent | latest (installer) | v0.23.6 | Nothing to do: owners get it with `hermes update`. Feishu, QQ Bot, DingTalk and Weixin move to plugins (installed automatically for homes that use them); the ByteRover and RetainDB memory providers are removed. Hivra's Feishu integration writes `FEISHU_APP_ID` and `FEISHU_APP_SECRET`; re-check it on an updated computer. The `RETAINDB_*` names in the runtime env list are now unused by Hermes but harmless. |
| CopilotKit/openbot | latest image | v1.2.12 | Keep `latest`. Seven additive migrations (no downtime, old server keeps working); stale approval requests now close themselves. Nothing Hivra sets changes. |
| nuphos/nuphos | latest image | runtime 0.1.95 | Fine as is. Adds the hybrid post-quantum TLS key exchange; no protocol change, rollback safe. |
| browser-use/bux | f17c1b3 | no new commits since 740a356 | Unchanged: bump the pin to 740a356 with the next provisioner release. |
| aaronjmars/aeon | newest commit | more commits | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | dsh 0.2.3-alpha.4 | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | ongoing work | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | main moved | Keep the patch; rebase still waits on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | Omarchy 4.6.0 (local models for coding agents, Secure Boot bootloader, new dock and apps) | Nothing for Hivra computers now. A new bootloader is a big change: test a fresh desktop computer before relying on it. |
| selkies-project/selkies | image digest | main moved | Leave the pinned digest. |
| LizardByte/Sunshine | latest | pre-release v2026.1206.211850 (Linux portal capture fallback, input fixes) | Leave until a stable release. |
| coreyhaines31/marketingskills | attribution only | v2.14.47 | Nothing to do; no longer shipped. |
| BankrBot/skills | copied skill text | not flagged | Hold. Still no root licence. |
| Inspiration projects | designs only | various (gVisor, Firecracker, substrate, Rakazo, Rowboat, ACP busy) | Nothing to merge. honcho stays AGPL-3.0, ideas only. |

Nothing was taken into the product this week: the only bumps (the gVisor
Claude terminal image and bux) sit under `dashboard/provisioner/` and wait for
the next provisioner release.

## Check of 2026-12-01

Covers 25 November to 1 December. No licence changes: every repository checked
still carries the licence recorded in `upstreams.json` (read from each
repository's licence file).

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | Upstream main is still at the commit merged on 12 November; nothing to merge into MonoCode Hub. |
| anthropics/claude-code | 2.1.292 | 2.1.333 | Take with the next provisioner release (now 2.1.333). Adds REVIEW.md support in `/code-review`, stopping one agent of a workflow, and a large set of mod (plugin) APIs. No breaking changes. |
| openai/codex | 0.149.1 | 0.172.0 (main moved, no new release) | Unchanged decision (live test first). |
| openclaw/openclaw | 2026.6.10 | 2026.11.13 | Unchanged decision (live test first). Mostly session, archive and automation fixes. The listed deprecations name `agents.defaults.model` as the canonical place for the default model, which is where the Hivra chat server already writes it, so no change is needed there. |
| NousResearch/hermes-agent | latest (installer) | v0.23.5 | Nothing to do: owners get it with `hermes update`. Another roll-up (338 PRs); curated notes come with v0.24.0. The dashboard now shows a "your dashboard is moving" notice; re-check the Desktop Webapp view on an updated computer. |
| CopilotKit/openbot | latest image | v1.2.3 | Keep `latest`. Four additive migrations at start (no downtime); app calls now time out after 300 s of silence instead of a flat 60 s; making a Bot on a member's own server public is now admin-only. Nothing Hivra sets changes. |
| nuphos/nuphos | latest image | runtime 0.1.83 | Fine as is. Each Hermes profile gets the root `.env` so provider keys work everywhere; a new OpenCode Go sign-in for DeepSeek Harness. No action needed. |
| browser-use/bux | f17c1b3 | 2 commits | Bump the pin to 740a356 with the next provisioner release: a one-line install fix (the skill is cloned from a directory the bux user can read) plus a Dependabot config. |
| aaronjmars/aeon | 8b8d719 | more commits | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | 0.2.3-alpha.3 | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | ongoing work | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | main moved | Keep the patch; rebase still waits on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | main moved | Nothing for Hivra computers. |
| selkies-project/selkies | image digest | main moved | Leave the pinned digest. |
| LizardByte/Sunshine | latest | pre-release v2026.1128.53041 (single-page web UI, duplicate-certificate pairing fix) | Leave until a stable release. |
| coreyhaines31/marketingskills | attribution only | v2.14.29 | Nothing to do; no longer shipped. |
| BankrBot/skills | copied skill text | more commits | Hold. Still no root licence. |
| Inspiration projects | designs only | various (gVisor, Firecracker, Rakazo, Rowboat, ACP busy) | Nothing to merge. honcho stays AGPL-3.0, ideas only. |

Nothing was taken into the product this week: the only bumps (Claude Code,
bux) sit under `dashboard/provisioner/` and wait for the next provisioner
release.

## Check of 2026-11-25

Covers 17 to 25 November. No licence changes: every repository checked still
carries the licence recorded in `upstreams.json`. Nine inspiration entries that
said "see repo" now name the licence their repository carries; one of them,
plastic-labs/honcho, is AGPL-3.0, so it stays ideas only, like beta9.

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | Upstream main is still at the commit merged on 12 November; nothing to merge into MonoCode Hub. |
| anthropics/claude-code | 2.1.292 | 2.1.332 | Take with the next provisioner release (now 2.1.332). Adds MCP-server skills (beta) and a `PreSkillShellCommand` hook; the rest are freeze, compaction and sign-in fixes (`claude auth login` now exits 1 when a login could not be saved). No breaking changes. |
| openai/codex | 0.149.1 | 0.172.0 | Still needs a live test first. `codex exec resume` now restores saved sandbox permissions and working folder; optional stdio MCP servers start on first tool call. |
| openclaw/openclaw | 2026.6.10 | 2026.11.10 | Unchanged decision (live test first). Node 24.22.1+ (or 26.12.1+) is now recommended; plugin setting `allowPromptInjection` is renamed `allowPromptModification` (Doctor migrates it); `openclaw update migrate` shows progress and backs up first. Hivra sets neither setting. |
| agent0ai/agent-zero | latest image | v2.16 | New launches already get it. Adds A0Cleaner (weekly cache clean-up), missed-schedule catch-up, Time Travel snapshot expiry on by default, and an idle browser that suspends after an hour. Covered by the weekly launch sweep; watch it after the v2.15 `.env` change. |
| NousResearch/hermes-agent | latest (installer) | v0.23.4 | Nothing to do: owners get it with `hermes update`. Another roll-up (229 PRs); new `hermes gateway migrate --backends` moves old serve/dashboard backends onto the gateway. Re-test `hermes config set model.default` and the Desktop Webapp on an updated computer. |
| CopilotKit/openbot | latest image | v1.1.3 | Keep `latest`. 1.1.x runs 14 additive migrations at start and drops `OPENBOT_MULTIPLE_ORGANIZATIONS`; Hivra runs single-user mode and never sets it. |
| nuphos/nuphos | latest image | runtime 0.1.78 | Fine as is. Codex picks up edited instructions on its next turn; no configuration changes. |
| aaronjmars/aeon | 8b8d719 | more commits | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | 0.2.2-rc.5, 0.2.3-alpha.2 | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | ongoing work | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | main moved | Keep the patch; rebase still waits on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | main moved | Nothing for Hivra computers. |
| selkies-project/selkies | image digest | main moved | Leave the pinned digest. |
| LizardByte/Sunshine | latest | pre-release v2026.1123.40502 | Leave until a stable release (the check script cannot tell pre-releases from tags). |
| coreyhaines31/marketingskills | attribution only | v2.14.28 | Nothing to do; no longer shipped. |
| BankrBot/skills | copied skill text | not flagged | Hold. Still no root licence. |
| Inspiration projects | designs only | various (ACP schema 1.35.0, OpenTelemetry collector 0.166.0, Rakazo, Rowboat, gVisor, Firecracker busy) | Nothing to merge. |

Nothing was taken into the product this week: the only bumps are agent pins
under `dashboard/provisioner/`, which wait for the next provisioner release.

## Check of 2026-11-17

Covers 12 to 17 November. No licence changes: every repository checked still
carries the licence recorded in `upstreams.json`. (huntaway's history was
rewritten for its 1.0.0 release; its licence file is new in git but still MIT.)

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | MonoCode Hub fork is already level with upstream main. |
| anthropics/claude-code | 2.1.292 | 2.1.326 | Take with the next provisioner release (now 2.1.326). Adds Code Mode with agent teams and clearer startup warnings; the rest are fixes, many around sign-in, settings and MCP. No breaking changes. |
| openai/codex | 0.149.1 | 0.169.0 | Still needs a live test first. `codex exec` now keeps project config and MCP servers off in untrusted folders even with `--sandbox workspace-write`; pass `--trust` to save trust. Check any Hivra use of `codex exec` before a bump. |
| openclaw/openclaw | 2026.6.10 | 2026.11.4 | Unchanged decision (live test first). A newer CLI now refuses to migrate a database an older gateway still uses, and `FS_SAFE_PYTHON_MODE` must be renamed to `FS_SAFE_NATIVE_MODE` before updating. |
| NousResearch/hermes-agent | latest (installer) | v0.23.2 | Nothing to do: owners get it with `hermes update`. A roll-up of about 2,000 merged PRs; full notes come with v0.24.0. Re-test `hermes config set model.default` on a computer that has updated. |
| agent0ai/agent-zero | v2.2 | v2.15 (no new release) | Unchanged decision (live test first). |
| CopilotKit/openbot | latest image | v1.0.3 | Keep `latest`; v1.0.3 is the release to pin if we pin. A skin rename and an Anthropic key fix. |
| nuphos/nuphos | latest image | runtime 0.1.62 | Fine as is. Restores a lost agent session instead of failing the prompt; rollback is safe. |
| aaronjmars/aeon | 8b8d719 | docs and skill-scan hardening | Leave (Ash no longer runs Aeon; customers still can). |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | 0.2.2-rc.3 | Leave. Still no stable 0.2. |
| block/buzz, block/buzz-app | desktop 0.5.20 | buzz-app 1.0.4 with search, ownership transfer and plugin sharing | Leave; the move to buzz-app is still open. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | renderer fence and DRM format fixes on main | Keep the patch; the rebase onto 0.16.0 is still waiting on a cursor test. |
| omacom/omarchy, omarchy-iso | latest | hardware support and translations | Nothing for Hivra computers. |
| selkies-project/selkies | image digest | the desktop now starts in the user's home; CI fixes | Leave the pinned digest. |
| LizardByte/Sunshine | latest | pre-release v2026.1116.150042 (single-page web UI, pairing fix) | Leave until a stable release. The repository now redirects to SunshineStream/Sunshine; same GPL-3.0 licence. |
| BankrBot/skills | copied skill text | weekly `bankr` sync, one new trading skill | Hold. Still no root licence. |
| Inspiration projects | designs only | various (ACP schema 1.32.0, Rakazo and Rowboat busy) | Nothing to merge. |

Nothing was taken into this repository this week: the only safe changes are
agent pins under `dashboard/provisioner/`, which wait for the next provisioner
release.

## Check of 2026-11-12 (second run, evening)

This run came the same day as the first full check, so it covers about half a
day of upstream work. No licence changes anywhere: every repository checked
still carries the licence recorded in `upstreams.json`.

| Repository | Hivra uses | What moved | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | nothing | MonoCode Hub fork is already level with upstream main. |
| anthropics/claude-code | 2.1.292 | 2.1.323 | Take with the next provisioner release (now 2.1.323 rather than 2.1.322). New opt-in Code Mode and plugin version ranges; the rest are fixes. |
| openai/codex | 0.149.1 | 0.168.0 | Still needs a live test first. 0.168.0 adds provider browsing in the TUI, runtime auth across backend paths and more Guardian review work. |
| NousResearch/hermes-agent | latest (installer) | 117 commits, no new release | Nothing to do. Mostly security fixes: credential refs withheld from MCP stdio children, Google OAuth redaction, Skills Hub redirect checks, gateway `/stop` authorisation, dashboard logout. Owners get them with `hermes update`. |
| openclaw/openclaw | 2026.6.10 | 34 commits, no new release | Unchanged decision (live test first). Includes a fix for updating from 2026.11.3 when Workboard is installed. |
| CopilotKit/openbot | latest image | 8 commits, no new release | Keep holding `latest`; consider pinning v1.0.2. |
| nuphos/nuphos | latest image | 2 commits | Fine as is. |
| block/buzz, block/buzz-app | desktop 0.5.20 | fixes; buzz-app added an upgrade guide for old Buzz app users | Leave; the move to buzz-app is still open. |
| selkies-project/selkies | image digest | HTTPS on a second port | Leave the pinned digest. |
| Inspiration projects | designs only | small changes | Nothing to merge. |

## Check of 2026-11-12

No licence changes anywhere.

| Repository | Hivra uses | Newest | Decision |
| --- | --- | --- | --- |
| hardbeat920/monocode | ported chat UI | 17 new commits (6-12 Nov) | Merged into the MonoCode Hub fork. All 17 touch the native app, mobile app and Rust crates; none touch the web files Hivra ported, so nothing to re-port here. |
| anthropics/claude-code | 2.1.292 | 2.1.322 | Take with the next provisioner release. No breaking changes in the changelog. |
| openai/codex | 0.149.1 | 0.167.2 | Needs a live test first: the npm package now execs the native binary, and sign-in was reworked. |
| openclaw/openclaw | 2026.6.10 | 2026.11.3 | Needs a live test first: requires Node 24+, config migrations (`openclaw doctor --fix`), new Control UI. |
| agent0ai/agent-zero | v2.2 | v2.15 | Needs a live test first: new dependencies, settings migration, self-updater changes. |
| NousResearch/hermes-agent | latest (installer) | v0.23.1 | Nothing to do. Owners already update with `hermes update`. Re-test `hermes config set model.default` when the next stable lands (config code changed on main). |
| CopilotKit/openbot | latest image | v1.0.2 | Hold `latest`; consider pinning v1.0.2. Unreleased main runs irreversible database migrations at start. |
| nuphos/nuphos | latest image | runtime 0.1.55 | Fine as is: fixes only. |
| aaronjmars/aeon | 8b8d719 | 350 commits ahead | Leave. Run the new stricter config validation before any bump. |
| deepseek-ai/deepseek-harness | 0.1.2-alpha.2 | 0.2.2-rc.2 | Leave. No stable 0.2 yet; it has breaking session and API changes, and `web_fetch` can now reach private addresses, which needs a sandbox review before any bump. |
| block/buzz | desktop 0.5.20 | desktop 0.5.28, relay 0.3.0 | Leave. Buzz 1.0 now lives in block/buzz-app; decide whether to move to it. |
| browser-use/bux | f17c1b3 | unchanged | Nothing to do. |
| Jakubantalik/thinking-orbs | 0.3.2 | 0.3.2 | Current. |
| hyprwm/aquamarine | 0.14.0 + Hivra patch | 0.16.0 | Upstream still lacks the cursor-plane hotspot fix, so keep the patch. Rebase it onto 0.16.0 for its crash fixes after a cursor test. |
| omacom/omarchy | latest | v4.5.0 | Test the CPU-render fix on a desktop computer; watch the upstream remote-desktop work. |
| selkies-project/selkies | image digest | main is a Rust rewrite | Leave the pinned digest. Re-pin only after a staging test of sign-in, env vars, audio and pointer. |
| LizardByte/Sunshine | latest | v2026.1112.40957 | Take: Linux input and CUDA fixes. |
| BankrBot/skills | copied skill text | weekly `bankr` updates, 4 new skills | Hold. The repository has no root licence; check each skill's own licence first. |
| Inspiration projects | designs only | various | Nothing to merge. |
