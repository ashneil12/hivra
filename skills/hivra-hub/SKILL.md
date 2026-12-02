---
name: hivra-hub
description: Turn any Windows, macOS, or Linux laptop into a lid-closed Hivra Host with 1 button, discover computers on Wi-Fi, run remote commands, stream desktops, and manage cloud servers via Hivra CLI & MCP.
---

# Hivra Hub — 1-Button Spare-Laptop Hosts, Remote Control & Cloud Servers

## 1. The 1-Button Way (No Terminal Required)

1. Install and open the **Hivra app** (macOS, Windows, or Linux) on your spare laptop and sign in.
2. Go to **Infrastructure → Home & Spare-Laptop Hosts** and press **Turn this computer into a Hivra Host** (optional: expand **Customize** to toggle lid-closed awake, remote terminal, desktop screen view, agent access, or Wi-Fi discovery).
3. Close the laptop lid and leave it plugged in. It connects automatically over outbound HTTPS (zero router port-forwarding) and appears **Online** in your main Hivra app within seconds.
4. Click **Open Computer** on your main machine to:
   - Run any command in **Terminal & Commands**
   - View & click/type on its screen in **Desktop Screen** (or launch 60fps Moonlight streaming on LAN)
   - Let your Hivra & coding agents run builds/servers on it

## 2. Coding Agent Setup (1-Sentence Prompt)

Once `hivra mcp` is added to Claude Code, Codex, Cursor, or Antigravity (`hivra mcp-config`), users can simply ask:

> "Use Hivra MCP to list my paired home hosts and run my project setup on my spare laptop."

### Exposed MCP tools (10 total)
- `hivra_status` — check CLI config and control plane reachability
- `hivra_discover_lan_hosts` — scan local Wi-Fi via UDP `hivra-lan-v1`
- `hivra_host_power_plan` — inspect OS lid-closed power policy without applying it
- `hivra_pair_lan_host` — pair a discovered LAN host using a single-use HTTPS claim token
- `hivra_list_hosts` — list paired home laptops and cloud connections
- `hivra_exec_on_host` — run any shell command on a paired home laptop over outbound HTTPS
- `hivra_capture_host_screen` — capture a live desktop frame from a paired laptop
- `hivra_list_targets` — list deployment targets
- `hivra_list_computers` — list agent computers
- `hivra_connect_hetzner` — connect a Hetzner Cloud API token

## 3. Terminal / Power-User CLI (1:1 Parity with the App)

```bash
# Connect CLI to Hivra
hivra login --url http://127.0.0.1:3000 --email you@example.com

# Turn a spare laptop into a lid-closed Host (supports --hub + --claim-token, --no-commands, --no-screen)
hivra host enable --lid-closed

# Discover & pair on local Wi-Fi
hivra discover
hivra hosts pair 192.168.1.42 --code ABCD-1234

# Run commands & inspect screen remotely from your main machine
hivra exec "Spare Laptop" "uname -a && docker ps"
hivra screen "Spare Laptop" --json

# Print MCP config for Claude Code / Codex / Cursor / Antigravity
hivra mcp-config
```

## Related
- Self-hosting the Hivra control plane via Docker: `skills/hivra-self-host/SKILL.md`
- Self-host quickstart: `docs/self-host/QUICKSTART.md`
