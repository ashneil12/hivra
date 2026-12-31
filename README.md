# Hivra

<p align="center">
  <strong>Open-source, self-hostable control plane and local-first CLI for AI agents - with persistent terminals, shared memory, fleet orchestration, and isolated sandboxes.</strong>
</p>

<p align="center">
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

## 60-Second Quick Start

### Option 1: One-command Docker self-host (~300 MB RAM, Docker Compose v2)

```bash
curl -fsSL https://raw.githubusercontent.com/ashneil12/hivra/main/self-host/install.sh | bash
```

Open `http://127.0.0.1:3000` in your browser to create your local operator account (no Hivra Cloud account required). Prebuilt `ghcr.io/ashneil12/hivra:latest` images target `linux/amd64`; on ARM64 / Apple Silicon hosts, pass `--from-source` from a local checkout below.

### Option 2: Run the CLI or self-host stack directly from a fresh git clone

```bash
git clone https://github.com/ashneil12/hivra.git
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
| **Bring your own compute** | Running agents on your own Proxmox VE server or pooled home/office hosts | [What ships today](docs/STATUS.md#agents) |
| **Managed compute** | Zero-infra hosted agents and isolated cloud sandboxes | [Hivra Cloud](https://hivra.cloud) ([status](docs/STATUS.md)) |

## Architecture & Modular Suite

This monorepo is the single source of truth for the Hivra control plane, CLI, desktop app, and modular agent-infrastructure suite:

| Module | What it does | Path in this repo |
| --- | --- | --- |
| **Control Plane** | Next.js dashboard, API routes, Supabase migrations, local operator auth, and provisioning | [`dashboard/`](dashboard/README.md) |
| **Self-Host Stack** | One-command Docker Compose bootstrap (Caddy, PostgreSQL 17, PostgREST, migrations) | [`self-host/`](self-host/README.md) |
| **Hivra CLI & MCP** | Persistent terminals, agent setup, Host Mode daemon, local memory, mesh, QA, and stdio MCP | [`services/hivra-cli/`](services/hivra-cli/README.md) |
| **Memory & Agent Link** | Cross-agent persistent memory (`hivra-mem`), capture hooks, stdio MCP, and self-hostable graph/worker backends | [`services/hivra-agent-link/`](services/hivra-agent-link/README.md) |
| **Fleet & Host Connector** | Spare-laptop Host Mode daemon, LAN discovery, tailnet detection, and outbound NAT-friendly Python connector | [`services/host-connector/`](services/host-connector/README.md) |
| **Isolated Sandboxes** | Multi-provider isolated agent sandbox runtime, attestation verification, and tamper-evident audit chains | [`services/hivra-sandbox/`](services/hivra-sandbox/README.md) |
| **Desktop App** | Open-source native Windows & Linux desktop client | [`apps/desktop/HivraDesktop`](apps/desktop/HivraDesktop) |
| **Agent Skills** | Public user and coding-agent skills (`hivra-hub`, `hivra-self-host`, `local-model-fine-tuning`) | [`skills/`](skills/) |

Supported agent runtimes include Hermes, Claude Code, Codex, Aeon, OpenClaw, Agent Zero, and DeepSeek Harness, plus the certified open-source catalog. Check [`docs/STATUS.md`](docs/STATUS.md) for exact availability by environment.

## Repository Layout

- `dashboard/` - Next.js control plane, API routes, Supabase migrations, provisioner scripts, and tests.
- `self-host/` - One-command Docker Compose self-host stack (`install.sh`, Caddy, PostgreSQL 17, PostgREST).
- `services/` - Hivra CLI, agent-link memory bridge, host connector, isolated sandbox runtime, session daemon, and Cloudflare Workers.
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

Open-source feature and fix pull requests target `canary`; `main` receives accepted open-source releases (which build `ghcr.io/ashneil12/hivra`). Merging here never auto-deploys managed hosting. See [`AGENTS.md`](AGENTS.md) and [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a PR.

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
