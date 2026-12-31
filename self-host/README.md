# Self-Hosting Hivra

Run the open-source Hivra control plane on your own Linux server (or locally with Docker).

## Quick Install

```bash
# 1. Read-only preflight check
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --check

# 2. Install on a VPS with your own domain (automatic Caddy HTTPS)
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --domain panel.example.com

# Zero-domain HTTPS (automatic sslip.io + Caddy)
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --auto-https

# Behind Cloudflare Tunnel (no ports 80/443 required)
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --tunnel-token <TOKEN>

# Local Docker preview on 127.0.0.1:3000
curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --local
```

On public installs, the container prints a one-time **Terminal Setup Code** (`setup-code.json`) required to create the first operator account so an exposed panel cannot be claimed by someone else.

## Day-2 Operations (`hivra-panel`)

```bash
hivra-panel status                 # show running services
hivra-panel logs [service]         # follow container logs
hivra-panel setup-code             # print pending first-run setup code
hivra-panel backup [--quiet]       # back up Postgres, /data, and .env
hivra-panel restore <stamp|path>   # restore a backup snapshot
hivra-panel upgrade [version]      # back up, pull image, refresh compose, and restart
hivra-panel domain <fqdn>          # update Caddy domain
hivra-panel schedule               # write /etc/cron.d/hivra-panel from settings
hivra-panel restart | stop | start # control stack lifecycle
```

To revert after a bad upgrade, restore a snapshot with `hivra-panel restore <stamp|path>` (or re-run `hivra-panel upgrade <previous-version>`).

## Ops & Security Center, APIs & MCP

- **Ops & Security Center UI:** `/dashboard/infrastructure/ops-center` — held high-risk command approvals, 15-minute Console Lock, time-boxed JIT SSH grants, Diagnose & Propose Fix, OpenBao external vaults, Daemon mTLS certificates, fleet policies, spend circuit breakers, S3 backup probe, and 1-click redacted Support Bundle download (`/api/self-host/support-bundle`).
- **OpenAPI 3.1 Spec & REST Tools:** `/api/v1/openapi.json` and `/api/v1/tools/<slug>` (auto-derived from the unified Hub tool catalog).
- **Accountless Install MCP:** `POST /api/mcp/install` (`/.well-known/mcp/server-card.json`).
- **Remote Hub MCP (OAuth 2.1 + PKCE):** `POST /api/mcp/hub` (`/.well-known/oauth-protected-resource`).

## CLI portability and safety commands

Install the CLI from the [source checkout](../services/hivra-cli/README.md#install-from-source), then run these commands.

```bash
hivra doctor --bundle          # redacted diagnostic ZIP bundle
hivra export ./workspace --out ./agent-bundle.zip # portable SHA-256 verified bundle (excludes .env/keys)
hivra import ./agent-bundle.zip --dir ./restored
hivra egress-proxy --port 8118 # local HTTP/CONNECT domain allowlist proxy
```
