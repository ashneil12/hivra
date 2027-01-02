# What Hivra offers today

**This is the single source of truth for availability.** It says what a person
can launch today, where it runs, and which owner decision put it there. Other
documents describe target designs (the vision, architecture and specs), the
order of work (the roadmap), acceptance evidence (verification status) or a
moment in history (release packets and snapshots). When any of them disagrees
with this file about whether something is available or in preview, this file
wins: fix the other document in the same change.

Update this file in the same pull request as any change to a launch catalog or
a status label. The code below is what actually decides availability; this file
must match it.

| What decides it | File |
| --- | --- |
| Agents that can be launched | `dashboard/src/lib/hivra/agent-catalog.ts` (`available`) |
| Computers that can be launched | `dashboard/src/lib/hivra/computer-catalog.ts` (`status`, `launchMode`), the Launch tiles in `dashboard/src/components/launch/LaunchJourney.tsx`, and `dashboard/src/lib/hivra/managed-gvisor-launch-config.ts` (managed Linux Sandbox admission) |
| Previews that are shown but not launchable (Buzz only) | `dashboard/src/lib/hivra/preview-catalog.ts` |
| Public wording for crawlers and the homepage | `dashboard/src/lib/llms-txt.ts` and `dashboard/src/components/landing/home/content.ts` |

## Agents

Launch includes seven agents by default. OpenBot and Nuphos each require their own deployment switch. Hivra Cloud requires a paid plan or, for
supported managed computers, [token-holder admission](#token-holder-access).
A free account alone works with a server the person connects.

The generic sign-up Launch chooser groups three starting agents first: Hermes
for research and automation, then Claude Code and Codex for coding. Hermes is
recommended there only when it fits the account's Hivra Cloud plan. Other
available agents and computers remain in Launch.

The [public agent directory](https://hivra.cloud/agents) gives each offered
agent a detail page. OpenBot and Nuphos appear only with their own deployment
switches on. An agent from the universal catalog appears only when the
catalog is enabled and the current manifest is certified; general-purpose
apps are listed separately.

| Agent | Status | Where it runs |
| --- | --- | --- |
| Claude Code | Available | Hivra Cloud or a Proxmox server you connected |
| Claude Code (sandbox) | Canary pilot only when configured; not generally available | One enrolled owner on an exact connected gVisor target. The pilot opens the official Claude Code terminal in a browser and stores project files and agent state in the sandbox workspace. This does not extend the VM's Hivra credits support to sandboxes. |
| Codex | Available | Hivra Cloud or a Proxmox server you connected |
| Hermes | Available | Hivra Cloud (paid plan) or a Proxmox server you connected ($0 with your own Venice API key or native provider setup; needs provisioner release 2026.11.12.1 or later). Existing Hermes agents keep running on their current lane. New launches on Canary and connected servers go to a Hivra computer running the official Hermes Agent (its own installer and web UI, updated with `hermes update`). The paid path on that computer was verified on Canary; availability on hivra.cloud requires owner-approved promotion and separate production verification |
| OpenClaw | Available | Hivra Cloud or a Proxmox server you connected |
| Agent Zero | Available | Hivra Cloud or a Proxmox server you connected |
| Aeon | Available | Hivra Cloud or a Proxmox server you connected |
| DeepSeek Harness | Available (alpha) | Hivra Cloud (paid plan) or a Proxmox server you connected ($0 with your own Venice API key; needs provisioner release 2026.11.10.5 or later and named HTTPS tunnel access) |
| OpenBot (CopilotKit) | Available where `NEXT_PUBLIC_HIVRA_OPENBOT_AGENT` is enabled | Hivra Cloud (paid plan) or a Proxmox server you connected ($0 with your own CopilotKit Intelligence key and model key; needs provisioner release 2026.11.12.4 or later) |
| Nuphos | Available where `NEXT_PUBLIC_HIVRA_NUPHOS_AGENT` is enabled | Hivra Cloud (paid plan) or a Proxmox server you connected ($0 with your own Nuphos and Claude sign-ins; needs provisioner release 2026.11.12.5 or later) |

Claude Code can sign in with the person's own Claude account, or run on Hivra
credits: Hivra translates its requests for Venice's Claude models and bills the
credits. Credits need a host on provisioner release 2026.11.10.2 or later.

The Venice launch promotion is an opt-in on Canary only. Its offer and claims
are unavailable in production; normal Venice model access is separate.

Hermes on a Hivra computer is the official Hermes Agent, unmodified: Hivra
creates the computer, runs Hermes's own installer, points it at Venice inference
(default model `deepseek-v4-1-flash`, or the person's own Venice key), and opens
Hermes's own web UI behind the Hivra sign-in at `/hermes/`. There is no
Hivra-built image, fork or patch. Owners update it with `hermes update` in
Terminal or the Update Hermes button on the agent's Manage tab. It needs
provisioner release 2026.11.12.1 or later and at least 1 CPU and 2 GB. The
runtime itself has no deployment switch: what Canary runs is what a production
promotion ships.

DeepSeek Harness runs DeepSeek's own coding agent in its own interface, reached
through Hivra's authenticated gateway. It launches with no browser and gets its
model at launch, because DeepSeek's own settings refuse a key from a remote
browser: it runs DeepSeek V4.1 Flash on Hivra credits by default, or on the
person's own Venice API key. It is labelled alpha because the upstream version it runs is pinned
at an alpha release. It has a [public agent page](https://hivra.cloud/agents/deepseek-harness).
It runs on Hivra Cloud (paid plan) or on a connected Proxmox server ($0 with your own Venice API key and provisioner release 2026.11.10.5 or later). Its Launch tile is not on
the first-run card, which stays at three choices.

### Token-holder access

**Gated and capacity-limited.** An admitted token holder can launch a supported
managed Hivra computer without a paid subscription. Where holder access is
enabled for the account, a new qualification requires holding $299 worth of
tokens for Pro (2 vCPU and 4 GB RAM) or $599 for Power (4 vCPU and 8 GB RAM).
The token amount is calculated from the live market price at qualification.
The recorded amount, token and tier stay locked rather than being repriced.

Qualification is not admission. New holder admissions are capped at 20% of
scheduler placement capacity, measured separately for vCPU and RAM, and the
requested allocation must fit on an eligible host. Qualified holders wait
when capacity is unavailable. Grandfathered usage can remain above the ceiling.

Managed holder launches require a runtime that can nap and save memory,
`HIVRA_SLEEP_MODE` set to `canary` or `on`, and a configured wake connection.
On eligible computers with sleep enabled in their stored settings, the policy
naps after four idle minutes and saves memory after twelve more minutes in nap.
Funding alone does not opt a computer in. Host controls, activity checks and
wake readiness still apply.

Canary evidence is limited to a separately gated, expiring standing-account QA
seat: managed Hermes launched, napped, saved memory, woke on signed-in Files
access with the workspace intact, and was deleted on Git build `bea43a89`.
That does not demonstrate normal token qualification or admission, customer
availability on hivra.cloud, or fleet capacity.

New Classic Hermes holder launches are unavailable. Existing Classic computers
with verified holder funding keep their admission and allocation. Classic
holder sleep is off by default. With
`HERMES_CLASSIC_HOLDER_SLEEP_ENABLED=true` on an eligible Proxmox host, it uses
the same four- and twelve-minute timings and resumes on owner access. It
requires a verifiable Classic VM, an idle Docker gateway and dashboard, and the
browser wake route. Uncovered channels and scheduled jobs keep it awake.

OpenBot on a Hivra computer is CopilotKit's official OpenBot image (MIT),
unmodified: Hivra pulls the latest release, runs it on the computer's loopback
in OpenBot's single-user mode, and serves OpenBot's own workspace at the root of
the computer's address behind the Hivra sign-in (the agent page opens
`/openbot/`). OpenBot will not start without a CopilotKit Intelligence key
(CopilotKit has a free plan), so the first open shows a one-step page to paste
it; Hivra keeps it on the computer only. Models run through Venice on Hivra
credits by default, and the owner can change provider in OpenBot's settings.
Owners update with the Update button, which pulls upstream's latest image and
puts the previous image and database back if the new one does not start. It
needs at least 1 CPU and 3 GB. It is not in the Launch list unless the
deployment sets `NEXT_PUBLIC_HIVRA_OPENBOT_AGENT=1`. The other app named
OpenBot (Nightly Labs) is not offered: its licence does not allow a paid host.

Nuphos on a Hivra computer is Nuphos's official runtime image (Apache-2.0,
Claude Code variant), unmodified: Hivra pulls the latest release and serves the
runtime's own console at the root of the computer's address behind the Hivra
sign-in (the agent page opens `/nuphos/`). The owner sets the console password,
presses Connect to Nuphos and then chats from the Nuphos apps with their own
Nuphos account and their own Claude sign-in; Hivra provides the computer, not the
model. Nuphos's servers reach the runtime at `/acp`, which the runtime guards
with each connected team's key. Owners update with the Update button. It is not
in the Launch list unless the deployment sets `NEXT_PUBLIC_HIVRA_NUPHOS_AGENT=1`.

The one-command Ubuntu connect gives Linux Sandbox only. The agents above, and Ubuntu Desktop, need a Proxmox VE server connected with SSH details to run on your own server.

## Desktop client

Hivra for Mac 0.3.0 is available as a signed, notarized [Mac installer](https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg) for Apple silicon and Intel on macOS 14 or later. Hivra for Windows 0.1.1 ([Windows installer](https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe), x64 NSIS, currently unsigned so Windows SmartScreen may prompt until Authenticode signing is configured) and Hivra for Linux 0.1.1 ([AppImage](https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.AppImage) and [Debian/Ubuntu `.deb`](https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.deb), x86_64) are published on GitHub Releases with signed Tauri auto-update feeds (`windows-updates` and `linux-updates`). The website and dashboard advertise all three where desktop browser sign-in is enabled and recommend the visitor's detected OS. Browser sign-in and return are verified on Canary for Mac; Windows and Linux packages passed automated CI install, launch, and `hivra://` deep-link smoke checks, while interactive browser sign-in acceptance on physical Windows/Linux desktops and production acceptance remain separate. These are clients for Hivra, not hosted macOS or Windows computers.

## Computers

| Computer | Status | Condition |
| --- | --- | --- |
| Ubuntu Desktop | Available | Hivra Cloud (paid plan), a Proxmox server you connected ($0; requires named HTTPS tunnel access), or a cloud provider VM on self-hosted Hivra with an HTTPS reverse proxy (no Cloudflare Tunnel required) |
| Linux computer | Available | Hivra Cloud (paid plan) or a Proxmox server you connected ($0; provisioner release 2026.11.10.4 or later, requires named HTTPS tunnel access). A headless Ubuntu computer with a terminal and files, no desktop. Attaching an agent to it is not supported yet. |
| Linux Sandbox | Available on a connected server or on Hivra Cloud where managed launch is enabled | An isolated gVisor shell for one-shot commands with a persistent workspace, not a full VM. Managed launch requires a paid plan and available storage. |
| Omarchy | Available, with a condition | Prepared computer on Hivra Cloud (paid plan required, subject to slot availability). Claiming verifies a clean-snapshot rollback (`hivra-clean-base`) before assigning the slot; deleting releases the claim and rolls the guest back. |
| Windows | Available, with a condition | On a Proxmox server you connected, from your own licensed Windows ISO. Hivra-managed Windows is not offered. |
| macOS | Not offered | Planned only. |

A new Omarchy claim first verifies a Proxmox clean-snapshot rollback
(`hivra-clean-base`, failing closed if the snapshot or `parent:` config is
unconfirmed), then runs the Omarchy refresh to verify the exact release,
migrations and rebooted kernel before Desktop opens. Existing owner opens do
not reset the guest or start a new refresh.
See [the rollout and recovery notes](release/OMARCHY-PREPARED-REFRESH.md).

Public copy says Omarchy (prepared computer) is available where configured on
Hivra Cloud with a verified clean-snapshot reset between claims.
Windows requires your own server and your licensed image. Neither is a preview.

### Managed Linux Sandbox

The production rollout enables managed Linux Sandbox (Light) on a paid plan
with `HIVRA_MANAGED_GVISOR_LAUNCH_ENABLED` and
`HIVRA_MANAGED_GVISOR_DISK_ADMISSION_ENABLED`. A deployment also needs a
valid host authority, connection, target and revision. Each managed sandbox
has an enforced storage limit, and Create or Start can be refused when storage
is unavailable. Files saved in the workspace survive Stop and owner Start;
running processes do not. The separate standing-account QA enrollment is
not part of the production rollout.

Automatic idle stop is a separate, default-off pilot on that same cohort, not
KVM sleep or checkpoint resume. Exact Git Canary build `be8cf08d` verified
three automatic-stop and explicit owner Start cycles with the workspace intact
and controlled low-disk admission refusals. The cohort expired and the gate
was verified off. That evidence does not show physical host RAM savings,
production capacity or public availability. See the
[idle-stop pilot runbook](release/MANAGED-GVISOR-IDLE-PILOT.md).

### Paid KVM sleep and wake

Paid KVM sleep requires both production sleep flags and an active KVM host
with sleep enabled. Public pages do not advertise paid sleep when no such
host is registered. When the paid KVM computer, host and connection are
eligible, the owner can opt in to sleep when idle in production. The canonical
Git Canary deployment defaults newly launched eligible paid managed KVMs to
Hibernate after 12 idle minutes. Existing settings and holder seat terms do
not change. A nap pauses the VM in memory. Hibernate saves its memory to disk;
supported owner access wakes it.
Active work, schedules or channels without a supported wake path can keep it
awake. Aeon (autonomous work) and interactive Linux desktops are excluded from
automatic KVM sleep. Self-managed computers, external providers, hosts without
sleep and non-KVM runtimes aren't covered by this default. This is not the
Linux Sandbox idle-stop pilot. A paid Codex KVM
verified automatic nap, hibernate and signed-in Files wake with its data intact
on Git Canary build `be8cf08d`. That wake took about 16 seconds end to end;
this is one measurement, not a fleet-wide or production timing claim.
See the [sleep rollout runbook](release/AGENT-SLEEP-ROLLOUT.md).

## Other surfaces

| Surface | Status |
| --- | --- |
| Buzz agent collaboration | Usable: connect a relay and install the sidecar on an eligible computer. Not a launch target. |
| Self-hosting the whole platform | Available (single-operator stack). Live-verified end-to-end Docker Compose stack (`self-host/install.sh`: Postgres 17, PostgREST, Caddy, standalone Hivra), browser first-run operator setup, installation-owned local operator auth, `/api/self-host/health`, Ops Center, OAuth 2.1 Hub MCP, OpenAPI 3.1, and `@hivra/cli` login. |
| Home & spare-laptop Host Mode + remote control | Available on hivra.cloud and self-host. 1-button **Turn this computer into a Hivra Host** (`hivra://host/enable`), dedicated Docker agent subnet & workspace jail isolation, 1-click **Pause Agents**, GPU & local AI runtime detection (Ollama, LM Studio, vLLM), workspace-jailed file transfer, async background jobs with log viewer, listening service discovery, outbound-only HTTPS command/screenshot polling, 4-tab **Open Computer** workspace (Terminal, Jobs & Services, Desktop Screen, Settings), and native support in `HivraMac`, `HivraDesktop`, and `@hivra/cli`. Includes Fleet OS controls (Mutagen shared-project sync, Tailnet detection & authenticated Private Preview Links, pooled Fleet Model Gateway with 429 failover, AES-256-GCM Fleet Secrets with zero-disk server-side injection, pinned Network Services / NAS board, machine roles, and smart cloud-overflow dispatch). Needs migrations `20261202010000_lan_host_nodes`, `20261202040000_lan_host_claim_tokens`, `20261202180000_lan_host_remote_control`, `20261202233000_lan_host_dev_commands`, and `20261203130000_fleet_os_mesh_sync_secrets_gateway`. |
| Coding-agent auto-connect & CLI Hub (`@hivra/cli` + MCP) | Available on hivra.cloud and self-host. 1-click **Install CLI** / **Connect Coding Agents** and `hivra setup` auto-wire Claude Code, Claude Desktop, Codex, Cursor, Windsurf, Antigravity, T3 Code, Gemini CLI, OpenCode, Pi, Grok CLI, Devin, Kiro, Factory Droid, Amp, Cline, Roo Code, Continue, Copilot CLI, Zed, Aider, and OpenHands (with or without MCP), plus universal `hivra peer invite` for Grok Bot, Devin, Manus, and any custom agent. Backed by PKCE browser login, 71-tool local stdio MCP server, Zero-MCP Shared Memory (`hivra mem`), Unified Local + Cloud Agent Mesh (`hivra peer` with zero-flag auto-attach context & boot autostart), and Local <-> Cloud Move (`hivra move`). |
| Free agent tools on `/tools` | Available on hivra.cloud and Canary (agent picker, running-cost calculator, free-model finder, job library, Telegram and Discord wizard, security check, SOUL.md builder). |
| Card trial | Built, off by default. While `HIVRA_CARD_TRIAL` is `on`, a first-time buyer of the entry plan (monthly) gets 7 days free in Stripe Checkout, with a card required and charged when the trial ends. During the trial the account has one agent with 1 vCPU and 2 GB, its Hivra Cloud agents sleep when idle and can't be kept awake, and the AI starter credit is $1. One trial per account and per card. Billing shows the trial with an "Upgrade to full Pro now" button that ends the trial and charges right away; changing plan during the trial also ends it. Trial accounts get no Venice promo credit or top-up bonus. With either pricing mode, the pricing page offers the trial only when enabled and the monthly entry price, Stripe Checkout, webhooks, and the database are configured. No App Store trial. Needs the `20261119150000_card_trial` migration. |
| Free plan closed to new sign-ups | Retired for BYO hardware and self-managed servers (2026-12-31). Connecting your own server, enrolling a host, and launching onto self-managed hardware are always free ($0) and never gated by `HIVRA_FREE_PLAN_CLOSED_AT`. Paid plans apply strictly to Hivra-hosted cloud compute, storage, and managed credits. |
| Personal Cloud Agent (Pip) | Available on hivra.cloud and Canary. When `NEXT_PUBLIC_HIVRA_FREE_CLOUD_AGENT=1`, `HIVRA_LITE_REQUIRE_ENTITLEMENT=1`, and the configured Worker (`services/lite-agent-worker`) are active, eligible accounts (paid/trial plans or qualified cloud-holder tiers) can create Personal Cloud Agents on Cloudflare Durable Objects with Shared Memory, built-in `web_search`, optional compute bridges (home computers or Hivra Cloud gVisor sandboxes where entitled), and a `/dashboard/launch?fromLite=<uuid>` handoff to upgrade onto a full computer. Managed replies and search bill against the included Starter allowance first (with daily UTC pace cap on Venice `deepseek-v4-1-flash`) and then Managed Venice credits, or run unmetered with the owner's own OpenAI-compatible key. Needs migration `20261202031500_cloud_starter_allowance_refund`. |
| Hivra Memory | Available on hivra.cloud and Canary. While `NEXT_PUBLIC_HIVRA_MEMORY` is `1`, the public page `/memory` describes a free cloud memory that any agent can share over MCP or HTTPS, and `/dashboard/memory` lets a signed-in account create and revoke memory keys, copy the setup for Claude Code, Codex, other MCP apps and plain HTTPS, see how much is stored and delete everything. Memories live in the memory Worker (`services/memory-worker`), one store per account; agents reach it directly with a key. The dashboard needs `HIVRA_MEMORY_URL` and `HIVRA_MEMORY_SECRET` set on the deployment. Not built yet: an installer, plugins for Hermes and OpenClaw, importing past chats. |
| Setup from a coding agent | Available on hivra.cloud and Canary: `/setup`, `/setup.md`, `/agent-guide.md`, and the link-and-code handshake (`POST /api/agent-setup`, the poll, and `/dashboard/agent-setup/<code>` when `HIVRA_AGENT_SETUP_HANDSHAKE=1`). It grants nothing on its own; the person still signs in and presses Launch. |
| Catalog view of Launch | Preview, off by default. While `NEXT_PUBLIC_HIVRA_LAUNCH_CATALOG` is `1`, Launch's Choose step gains a search, an agents and computers filter and "Browse by job", and each tile opens a page (what it is, who makes it, how you talk to it, good first tasks, a picture) before Review, and Home suggests up to two agents the owner does not run yet under "Try next". It lists exactly what Launch already offers and changes nothing about what can launch. Once use is known, agents more people use are listed first. |
| Universal catalog agents and open-source apps | Available on deployments with `NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG=1` in two tiers across all registered manifests: **Verified** (checked-in passing Canary certification for the exact manifest hash on an admitted launch seal) and **Community Catalog** (unlocked click-to-try OSI open-source apps with local determinism checks for license, container boot, gateway proxy, and idle-memory floor, without live Canary certification claims). Deployments without the flag do not offer the apps; existing computers remain manageable. The catalog now holds 1003 entries: personal agents (Nanobot, ZeroClaw, PicoClaw), coding agents and CLIs (OpenCode, Goose, OpenHands, Aider, Qwen Code), an AI workspace (AnythingLLM), AI infrastructure (Qdrant, Chroma, Ollama, New API), developer tools (Gogs, draw.io, Excalidraw, Mermaid Live Editor, CyberChef, Swagger UI, Node-RED, Kanboard, Kroki, Syncthing, Jenkins, ClickHouse, Appsmith, Dufs, Gotenberg, ConvertX, Termix, Dagu, Apache Solr), productivity (Memos, Wallos, Shiori, Actual Budget, Mealie, Vaultwarden, IT-Tools, TriliumNext Notes, FreshRSS, Nextcloud, Miniflux, Docmost, Wiki.js, Linkwarden, HedgeDoc, RSSHub, ezBookkeeping, PairDrop, Artalk, Apache Answer, SilverBullet, Wakapi, Stump, The Lounge, WeKan, AirTrail, AdventureLog), dashboards (Dashy, Homepage, Flame, Homer, Sun-Panel), monitoring and operations (Uptime Kuma, Grafana, Beszel, OpenSpeedTest, Netdata, Traccar, Umami, OpenObserve, AdGuard Home, Zoraxy, LibreSpeed) and media (Audiobookshelf, Kavita, Calibre-Web, Suwayomi, Komga, Immich, Profilarr, Owncast). Twenty-one entries use the `docker-stack` runtime (an app plus supporting services, with generated shared secrets where configured), including Umami, WeKan, AirTrail and AdventureLog. Candidates that failed the gateway check (apps that build absolute redirects or links from the loopback Host, collide with the reserved `/app/` path, or require admin credentials) were removed from the registry; several are recorded as `needs-secret` or `needs-public-url` in `dashboard/catalog-curation/candidates.jsonl` pending a credential model; the public-origin placeholder (`${HIVRA_PUBLIC_ORIGIN}`, `${HIVRA_PUBLIC_HOST}`) and generated per-app secrets now exist in the manifest schema and guest runner, and a `docker-stack` runtime renders multi-container apps as a hardened Compose project. Provisioner release 2026.11.20.5 carries the runner, the `/login` gateway fix for catalog apps and the matching admission migration `20261121100000_provider_release_admission_2026_11_20_5.sql`. Every expansion entry passed the deterministic local verifier (`dashboard/scripts/catalog-curator/verify-candidate.mjs`: GitHub SPDX licence check, image platform check, boot with guest-runner-equivalent flags, `/app/` gateway proxy emulation including redirect and login-form checks, idle-memory floor) with committed evidence under `dashboard/catalog-curation/evidence/`; this proves local boot and gateway checks, not a live Canary launch or app sign-in. The licence gate accepts all OSI-approved open-source SPDX ids including copyleft (GPL, AGPL, LGPL, MPL); source-available and unclassified licences are still rejected. Manifests are split per category under `dashboard/src/lib/hivra/catalog-manifests/manifests/` and all derived surfaces (launch contracts, resource policies, wake profiles, SQL canonical surfaces/actions, native route grammar, launch sweep, migration metadata) come from the catalog. Backed by the shared `catalog-app` guest runner (`hivra-catalog-app.py`, launch document v5, `/app/` gateway proxy, and generic in-place updates). Needs provisioner release `2026.11.20.4` or later and migrations `20261120160000_universal_catalog_apps`, `20261120161000_provider_release_admission_2026_11_20_2`, `20261120162000_provider_release_admission_2026_11_20_3`, `20261120163000_provider_release_admission_2026_11_20_4` and `20261121090000_catalog_app_slug_surfaces`. See the next row for the verified launch set. Rustpad is a managed Canary pilot on provisioner `2026.11.26.1`, pinned to its reviewed OCI digest; its editor loads a versioned Monaco runtime from jsDelivr, and its pads are temporary. |
| Live catalog certification | The certified launch set contains 115 entries exported from the live Canary certification ledger in `dashboard/src/lib/hivra/catalog-manifests/certification-allowlist.json` (including Rustpad on the pinned `2026.11.26.1` seal). Each pass records its original admitted seal from `dashboard/src/lib/hivra/catalog-manifests/launch-seals.json`. Digest-pinned manifests require proof on the exact pin-capable seal. When the universal catalog flag is enabled, entries with current certifications are promoted to **Verified** (and exposed on public catalog/SEO surfaces); uncertified or expired OSI entries remain launchable as **Community Catalog** click-to-try apps. Only the dedicated standing account runs promotion sweeps on canonical Git Canary. The [runner guide](release/CATALOG-CERTIFICATION-RUNNER.md) explains how to refresh the allowlist after a new pass or regression. |
| Deploy from a GitHub link | Available on hivra.cloud and Canary (enabled alongside `NEXT_PUBLIC_HIVRA_UNIVERSAL_CATALOG`). Signed-in users paste any public GitHub repository URL into Launch; Hivra inspects Compose files, README `docker run` commands, or `Dockerfile` hints server-side, surfaces the upstream license (requiring explicit confirmation for source-available or custom licenses), lets the user edit settings, and deploys the container (`docker-web` or `docker-stack`, never arbitrary shell `cli-web` commands) onto the user's own Hivra computer through the shared `catalog-app` runner on loopback port 3500 behind Hivra's authenticated gateway. |
| Maker claims on catalog pages | Preview, off by default, with a switch of its own: `NEXT_PUBLIC_HIVRA_MAKER_CLAIMS` is `1` and the catalog view of Launch is on. A maker proves they run an agent's project by adding a file with a line Hivra gives them to the project's repository. A proven claim marks the page as claimed and shows the maker how the agent is used on Hivra (people, launches, hours, the share still running after two weeks) and a launch button for their README. Maker earnings are shown as not turned on: nothing is paid. Editing a page and proof by DNS record are not built. |
| Direct sign-in to a computer | Usable once a computer runs provisioner release 2026.11.21.1. Opening the computer's address in a browser leads to a sign-in page rather than the bare "box is private" page; the owner can set or clear their own computer password from the agent page (Direct sign-in), or keep using the dashboard sign-in and Connect app links. The computer stores only the password digest, and API clients still get a plain 401. |
| Hermes Desktop remote connection | Requires connection service release 2026.11.22.1 and a compatible Hermes version. On the Hermes agent page, **Connect app** provides the Remote URL and session token for the installed Hermes Desktop app. On the same release, the bare browser address opens the native Hermes or Agent Zero sign-in. |
| Canary only, not yet on hivra.cloud | Listed in the "Where things stand" paragraph of [the roadmap](../ROADMAP.md). Nothing reaches hivra.cloud until the owner approves a production promotion. |

Chroma is a REST API, not a web dashboard. The catalog's Open destination is
the upstream interactive REST API reference, through the existing authenticated
gateway; live certification of that destination is pending.

## Owner decisions

Newest first. Record a decision here when the owner makes it, with the date,
and update every document it contradicts.

| Date | Decision |
| --- | --- |
| 2026-11-26 | Supported managed Hivra computers can launch through gated token-holder admission without a paid subscription. See [token-holder access](#token-holder-access) for the requirements and verification status. |
| 2026-11-19 | Hivra offers a free trial instead of a free version: 7 days of the entry plan with a card required, on a smaller computer that sleeps when idle. It ships behind `HIVRA_CARD_TRIAL`, off by default. |
| 2026-10-21 | Hivra runs no free computer; a free account works with a computer the person connects. The paid-plan-only requirement was updated by the token-holder decision above. |
| 2026-09-30 | Windows and Omarchy are offered, not in private preview. Each keeps its condition (see Computers). |
| 2026-09-30 | Copy may call Hivra open source and self-hostable and link the repository. The licence file is authoritative; copy never names the licence and never says "public domain". |

## Where the rest of the documentation fits

See [the documentation index](README.md). In short: current guides and
contracts first, then target designs, then dated records that describe one
moment and are never read as current status.
