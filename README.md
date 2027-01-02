<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />
    <img src="docs/assets/hero-dark.png" alt="Hivra: open-source control plane and local-first CLI for AI agents" width="860" />
  </picture>
</p>

# Hivra

<p align="center">
  <strong>Open-source, self-hostable control plane and local-first CLI for AI agents - with persistent terminals, shared memory, fleet orchestration, and encrypted sandboxes.</strong>
</p>

<p align="center">
  <a href="#download-hivra-app">Download App</a> ·
  <a href="#60-second-quick-start">60-Second Quick Start</a> ·
  <a href="docs/self-host/QUICKSTART.md">Self-Host Quickstart</a> ·
  <a href="docs/STATUS.md">What Ships Today</a> ·
  <a href="docs/PRODUCT-ARCHITECTURE.md">Architecture</a> ·
  <a href="HIVRA_AGENT_GUIDE.md">Agent Handbook</a> ·
  <a href="https://hivra.cloud">Hivra Cloud</a>
</p>

<p align="center">
  <img src="docs/assets/hivra-demo.gif" alt="Hivra Dark Vesper CLI and self-host workflow demo" width="860" />
  <br />
  <sub>Real CLI execution: <code>self-host/install.sh --local --dry-run</code>, <code>hivra setup</code>, <code>hivra features</code>, <code>hivra mem remember</code>, <code>hivra checkpoint</code>, and <code>hivra host up --dry-run</code>.</sub>
</p>

Hivra gives every AI agent its own durable computer and shared toolchain across your laptop, home servers, and cloud infrastructure. Run everything locally and self-hosted with zero external account required, or use [Hivra Cloud](https://hivra.cloud) for managed compute.

<a id="download-hivra-app"></a>

## Download the Hivra App

Install the native desktop client for one-click access to your agents, `hivra://` links, and Host Mode - or visit the [Hivra download hub](https://hivra.cloud/download).

| Platform | Direct Download | Notes |
| --- | --- | --- |
| **macOS** | [Download Hivra.dmg (v0.3.0)](https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg) | Apple silicon & Intel, macOS 14+, signed & notarized |
| **Windows** | [Download x64 Setup `.exe` (v0.1.1)](https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe) | 64-bit Windows 10/11 NSIS installer · Currently unsigned (Windows SmartScreen may prompt until Authenticode signing is configured; verify [`SHA256SUMS.txt`](https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/SHA256SUMS.txt)) |
| **Linux** | [Download AppImage (v0.1.1)](https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.AppImage) · [`.deb` (Ubuntu / Debian)](https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.deb) | 64-bit (`x86_64`) with signed Tauri auto-update feeds |

The Windows and Linux desktop app is open source, built with Rust and Tauri in [`apps/desktop/HivraDesktop`](apps/desktop/HivraDesktop). Closing the app window never stops your remote computers or agents; these are desktop clients for Hivra, not hosted macOS or Windows machines (see [`docs/STATUS.md`](docs/STATUS.md#desktop-client)).

## 60-Second Quick Start

### Option 1: One-command Docker self-host (~300 MB RAM, Docker Compose v2)

```bash
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash
```

Open `http://127.0.0.1:3000` in your browser to create your local operator account (no Hivra Cloud account required). Prebuilt `ghcr.io/hivra-cloud/hivra:latest` images target `linux/amd64`; on ARM64 / Apple Silicon hosts, pass `--from-source` from a local checkout below.

### Option 2: Run the CLI or self-host stack directly from a fresh git clone

```bash
git clone https://github.com/hivra-cloud/hivra.git
cd hivra

# Install the local `hivra` CLI shim from source (Node 20+, zero dependencies)
node services/hivra-cli/bin/hivra.mjs cli install
hivra --version

# Or run directly without installing a shim
node services/hivra-cli/bin/hivra.mjs --help

# Or build and boot the full self-host Docker stack from local source (works on amd64 & ARM64)
bash self-host/install.sh --from-source
```

For coding agents (Claude Code, Codex, and others), point your agent at [`skills/hivra-self-host/SKILL.md`](skills/hivra-self-host/SKILL.md) - `self-host/install.sh` supports `--check`, `--dry-run`, `--yes`, and `--json`.

### Option 3: Source-checkout dashboard dev & recovery rehearsal

```bash
cd dashboard
npm ci
npm run self-host:doctor
npm run self-host:init
npm run self-host:start
```

Read [docs/self-host/QUICKSTART.md](docs/self-host/QUICKSTART.md) for prerequisites, custom domain HTTPS (`--domain`), Cloudflare Tunnel mode (`--tunnel-token`), backups, and connecting agent compute.

## Choose How to Run Hivra

| Mode | Best for | Entry point |
| --- | --- | --- |
| **Self-hosted control plane** | Full local ownership on a laptop, home server, or VPS with local operator auth | [Self-host quickstart](docs/self-host/QUICKSTART.md) |
| **Bring your own compute** | Running agents on your own Linux server or pooled home/office hosts | [What ships today](docs/STATUS.md#agents) |
| **Managed compute** | Zero-infra hosted agents and cloud sandboxes | [Hivra Cloud](https://hivra.cloud) ([status](docs/STATUS.md)) |

## Architecture & Modular Suite

This monorepo is the single source of truth for the Hivra control plane, CLI, desktop app, and modular agent-infrastructure suite:

| Module | What it does | Path in this repo |
| --- | --- | --- |
| **Control Plane** | Next.js dashboard, API routes, Supabase migrations, local operator auth, and provisioning | [`dashboard/`](dashboard/README.md) |
| **Self-Host Stack** | One-command Docker Compose bootstrap (Caddy, PostgreSQL 17, PostgREST, migrations) | [`self-host/`](self-host/README.md) |
| **Hivra CLI & MCP** | Persistent terminals, agent setup, Host Mode service, local memory, mesh, QA, and stdio MCP | [`services/hivra-cli/`](services/hivra-cli/README.md) |
| **Memory & Agent Link** | Cross-agent persistent memory (`hivra-mem`), capture hooks, stdio MCP, and self-hostable graph/worker backends | [`services/hivra-agent-link/`](services/hivra-agent-link/README.md) |
| **Fleet & Host Connector** | Spare-laptop Host Mode service, LAN discovery, tailnet detection, and outbound NAT-friendly Python connector | [`services/host-connector/`](services/host-connector/README.md) |
| **Isolated Sandboxes** | Multi-provider isolated agent sandbox runtime, attestation verification, and tamper-evident audit chains | [`services/hivra-sandbox/`](services/hivra-sandbox/README.md) |
| **Desktop App** | Open-source native Windows & Linux desktop client | [`apps/desktop/HivraDesktop`](apps/desktop/HivraDesktop) |
| **Agent Skills** | Public user and coding-agent skills (`hivra-hub`, `hivra-self-host`, `local-model-fine-tuning`) | [`skills/`](skills/) |

Supported agent runtimes include Hermes, Claude Code, Codex, Aeon, OpenClaw, Agent Zero, and DeepSeek Harness, plus the certified open-source catalog. Check [`docs/STATUS.md`](docs/STATUS.md) for exact availability by environment.

## Repository Layout

- `dashboard/` - Next.js control plane, API routes, Supabase migrations, provisioner scripts, and tests.
- `self-host/` - One-command Docker Compose self-host stack (`install.sh`, Caddy, PostgreSQL 17, PostgREST).
- `services/` - Hivra CLI, agent-link memory bridge, host connector, encrypted sandbox runtime, persistent session runner, and Cloudflare Workers.
- `apps/` - Native Windows and Linux desktop client (`apps/desktop/HivraDesktop`).
- `skills/` - Public coding-agent skills (`hivra-hub`, `hivra-self-host`, [`local-model-fine-tuning`](skills/local-model-fine-tuning/README.md)).
- `docs/` - Architecture, security model, self-host quickstart, status ledger, and release specifications.
- `scripts/` - Verification, release staging, and hygiene checks.
- `contracts/` - Smart-contract workspace (separate from the agent-computer API layer).

## Development & Verification

Full dashboard development and verification commands live in [`dashboard/README.md`](dashboard/README.md):

```bash
# Local dev server (Node 22.22+ LTS, npm 10+)
cd dashboard
npm ci
npm run dev

# Standalone self-host build (matches self-host/Dockerfile) & artifact check
HIVRA_AUTH_MODE=local HIVRA_STANDALONE_BUILD=1 npm run build -- --webpack
npm run verify:public-artifact

# Core dashboard & formal verification suites
npm run lint
npm run typecheck
npm run test:ci
npm run verify:formal

# Component & hygiene suites (from repository root)
(cd services/hivra-cli && npm test)
(cd apps/desktop/HivraDesktop/src-tauri && cargo test)
node scripts/release/public-tree-hygiene.mjs
node dashboard/scripts/check-test-wiring.cjs
```

Open-source feature and fix pull requests target `canary`; `main` receives accepted open-source releases (which build `ghcr.io/hivra-cloud/hivra`). Merging here never auto-deploys managed hosting. See [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a PR.

## Documentation

- [Documentation Index](docs/README.md)
- [What Ships Today (`docs/STATUS.md`)](docs/STATUS.md)
- [Self-Host Quickstart (`docs/self-host/QUICKSTART.md`)](docs/self-host/QUICKSTART.md)
- [Complete Agent Handbook (`HIVRA_AGENT_GUIDE.md`)](HIVRA_AGENT_GUIDE.md) (also served at `https://hivra.cloud/agent-guide.md`)
- [Product Architecture](docs/PRODUCT-ARCHITECTURE.md) and [Product Vision](VISION.md)
- [Security Model](docs/SECURITY-MODEL.md) and [Vulnerability Reporting](SECURITY.md)
- [Open-Source Boundary](docs/OPEN-SOURCE-BOUNDARY.md) and [Managed Release Process](docs/release/MANAGED-HOSTING-RELEASES.md)
- [Active Roadmap](ROADMAP.md)

## Licensing & Release Boundaries

Hivra-owned source is open source; see [`LICENSE`](LICENSE) for full license terms. Forks and competing hosted services are permitted; the [trademark policy](TRADEMARKS.md) prevents confusion about who operates or endorses a distribution, not competition.

Third-party dependencies, agent runtimes, images, assets, and services keep their own terms. Do not publish a release artifact until its required notices, exact inventory, and applicable release checks pass. See [public release boundaries](docs/release/PUBLIC-TRANSITION.md).

Never commit credentials, customer data, production host inventory, or live access details.
