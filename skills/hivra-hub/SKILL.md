---
name: hivra-hub
description: Use Hivra as the central hub for spare-laptop home hosts, LAN auto-discovery, and cloud servers via the hivra CLI and MCP server.
---

# Hivra Hub — Spare Laptops, LAN Discovery, and Cloud Servers

Use this skill when a user asks an agent (Claude Code, Codex, Cursor, Antigravity) to:
- Turn an old Windows, macOS, or Linux laptop into a lid-closed low-power home server ("Host Mode")
- Auto-discover Hivra hosts on the local network and pair them to a Hivra control plane
- Manage home servers and cloud servers (e.g. Hetzner BYO API key) from one Hivra hub

## 1. Install or run the CLI

The CLI lives in `services/hivra-cli/` in this repo (zero runtime dependencies, Node 20+):

```bash
# From a local checkout of https://github.com/ashneil12/hivra
node services/hivra-cli/bin/hivra.mjs --help

# Or once installed globally / via npx
npx @hivra/cli --help
```

## 2. Connect the CLI to a Hivra control plane

For a self-hosted Hivra stack (e.g. `http://127.0.0.1:3000` or `https://hivra.home.arpa`):

```bash
hivra login --url http://127.0.0.1:3000 --email you@example.com
```

Or supply an existing session token:

```bash
hivra login --url http://127.0.0.1:3000 --token <session-token>
```

## 3. Turn a spare laptop into a lid-closed Hivra Host

Run on the secondary Windows, macOS, or Linux laptop:

```bash
# Preview OS power changes without mutating system settings
hivra host enable --lid-closed --dry-run

# Apply lid-closed low-power awake policy + start LAN beacon + pairing daemon
hivra host enable --lid-closed
```

What Host Mode does per OS:
- **Windows:** Uses `powercfg` to set AC lid-close action to `Do nothing` (`LIDACTION = 0`) and turns the display off after 1 minute on AC power, while saving the previous policy so `hivra host disable` restores it cleanly.
- **macOS:** Runs `caffeinate -s -i` to prevent idle/system sleep on AC power while letting the display turn off.
- **Linux:** Runs `systemd-inhibit --what=idle:handle-lid-switch` so closing the lid does not suspend the host.

When started, the host prints a one-time pairing code (e.g. `ABCD-1234`) and answers `hivra-lan-v1` UDP discovery probes on port `41234` (multicast `224.0.0.251` + broadcast + loopback).

To restore normal laptop sleep behavior later:

```bash
hivra host disable
```

### Connect directly to Hivra Cloud (zero router ports, any Wi-Fi)

In the Hivra dashboard (**Infrastructure → Home & Spare-Laptop Hosts**), click **Generate 5-min join command** to mint a single-use `hvc_...` claim token, then run it on the spare laptop:

```bash
npx @hivra/cli host enable --lid-closed --hub https://hivra.cloud --claim-token hvc_...
```

The laptop exchanges the single-use claim token directly over HTTPS and receives its permanent `hvn_...` heartbeat token over TLS — no long-lived credential ever crosses local Wi-Fi.

## 4. Auto-discover and pair LAN hosts from your main machine

```bash
# Scan the local network for Hivra hosts
hivra discover --json

# Pair a discovered host using the one-time code shown on the host
hivra pair 192.168.1.42 --code ABCD-1234

# Verify paired hosts and online heartbeat status
hivra hosts --json
```

Pairing also works from the Hivra dashboard under **Infrastructure → Local Network Hosts**, and from the native desktop apps:
- **macOS (`HivraMac`):** Settings → **Host & LAN**
- **Windows / Linux (`HivraDesktop`):** **Host Mode & LAN** screen

## 5. Wire Hivra as an MCP server for coding agents

Print the ready-to-paste MCP client configuration:

```bash
hivra mcp-config
```

Or run the stdio MCP server directly:

```bash
hivra mcp
```

Exposed MCP tools:
- `hivra_status` — check CLI config and control plane reachability
- `hivra_discover_lan_hosts` — scan the LAN via UDP `hivra-lan-v1`
- `hivra_host_power_plan` — inspect the OS lid-closed power policy without applying it
- `hivra_pair_lan_host` — pair a discovered LAN host with its one-time code
- `hivra_list_hosts` — list paired LAN host nodes and heartbeat status
- `hivra_list_targets` — list deployment targets
- `hivra_list_computers` — list agent computers
- `hivra_connect_hetzner` — connect a Hetzner Cloud API token to the Hivra hub

## 6. Cloud servers (Hetzner BYO API key)

```bash
hivra cloud connect hetzner --token <hetzner-api-token> --label "Hetzner EU"
hivra targets --json
hivra computers --json
```

## Related

- Self-hosting the Hivra control plane via Docker: `skills/hivra-self-host/SKILL.md`
- Self-host quickstart: `docs/self-host/QUICKSTART.md`
