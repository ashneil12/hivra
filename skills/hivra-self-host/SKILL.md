---
name: hivra-self-host
description: Install, verify, and operate self-hosted Hivra as a control plane for AI agent computers on a home server, VPS, or laptop. Use when a user asks to set up a home server for AI agents, self-host Hivra, connect an Ubuntu/Proxmox/Hetzner server to Hivra, or upgrade/back up a Hivra self-host installation.
---

# Self-Host Hivra (Agent Playbook)

Use this skill whenever the user wants a clean, isolated home server or VPS control plane for running AI agents (Claude Code, Codex, Hermes, OpenClaw, Agent Zero) instead of hand-rolling ad-hoc SSH/Docker scripts.

## Prerequisites

- Docker with Docker Compose v2 (`docker compose version`)
- `curl` plus either `python3` or `node` (used only to generate installation secrets; no Node.js or Supabase CLI is required on the host)
- ~350 MB free RAM for the control plane (`postgres:17-alpine` + `postgrest` + `caddy` + `hivra`)

## 1. Install Hivra (1 Command)

Run a dry run first when checking prerequisites:

```bash
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --dry-run --json
```

Install locally (binds to `127.0.0.1:3000`):

```bash
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --yes --json
```

Install on a VPS or home server with automatic Let's Encrypt HTTPS (DNS A/AAAA record must point to the host on ports 80 and 443):

```bash
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --yes --domain hivra.example.com --json
```

Or build from a local git checkout:

```bash
bash self-host/install.sh --from-source --yes --json
```

Never print or commit the generated `~/.hivra/.env` file. It is created with mode `0600` and preserves existing secrets on re-runs.

## 2. Verify Readiness

Check the dedicated self-host health endpoint:

```bash
curl -fsS http://127.0.0.1:3000/api/self-host/health
```

Expected healthy response before first-run onboarding:

```json
{
  "status": "healthy",
  "mode": "self-host",
  "db": { "status": "up", "latency_ms": 4 },
  "setup": { "needsSetup": true }
}
```

## 3. Complete First-Run Operator Setup

1. Direct the user to open the URL printed by `install.sh` (`http://127.0.0.1:3000` or `https://<domain>`).
2. Because `setup.needsSetup` is `true`, `/sign-in` displays the **Create your Hivra operator** form.
3. The user enters their name, email, and a password (12+ characters). Hivra hashes the password with `scrypt`, claims the single installation operator atomically, and signs them into `/dashboard`.

## 4. Connect Compute

Once signed in, open **Infrastructure** in the Hivra dashboard:

- **Any existing Ubuntu/Linux server (VPS, bare metal, home lab):** Click **Connect a server you already have** and run the one-command `/enroll` script on that server. Confirm **"Is this your server?"** in Hivra, then prepare gVisor isolation.
- **Home server behind NAT (no inbound ports):** Use `services/host-connector/` (`sudo bash install.sh < config.json`) so the machine connects outbound over WebSocket while SSH stays end-to-end pinned.
- **Hetzner Cloud:** Paste a Hetzner Cloud API token in Simple mode to provision and prepare isolated VMs with automatic `sslip.io` + Caddy TLS (no Hivra Cloud or Cloudflare account required).
- **Proxmox VE:** Use Advanced SSH mode with pinned host key fingerprint to prepare KVM guests.

## 5. Operate & Upgrade

```bash
# Check status and logs
docker compose -f ~/.hivra/docker-compose.yml --env-file ~/.hivra/.env ps
docker compose -f ~/.hivra/docker-compose.yml --env-file ~/.hivra/.env logs -f hivra

# Upgrade to the latest published image (migrations run automatically on boot)
docker compose -f ~/.hivra/docker-compose.yml --env-file ~/.hivra/.env pull
docker compose -f ~/.hivra/docker-compose.yml --env-file ~/.hivra/.env up -d

# Stop without deleting volumes
docker compose -f ~/.hivra/docker-compose.yml --env-file ~/.hivra/.env down
```

## Next: Pair spare laptops & wire coding agents

Once the control plane is up, see `skills/hivra-hub/SKILL.md` to:
- Enable lid-closed low-power **Host Mode** on a spare Windows, macOS, or Linux laptop (`hivra host enable --lid-closed`)
- Auto-discover and pair LAN hosts (`hivra discover`, `hivra pair <ip> --code <CODE>`)
- Expose Hivra as an MCP server for Claude Code, Codex, Cursor, or Antigravity (`hivra mcp-config`)
