---
name: hivra-hub
description: Turn any Windows, macOS, or Linux laptop into a lid-closed Hivra Host with 1 button, auto-connect T3 Code / Claude Code / Codex / Cursor / Windsurf / Antigravity in 1 click, run remote commands on home laptops and Hivra Cloud computers, and stream desktops.
---

# Hivra Hub — 1-Button Spare-Laptop Hosts, Coding-Agent Auto-Connect & Cloud Computers

## 1. Turn Any Spare Laptop into a Hivra Host (1 Button)

1. Install and open the **Hivra app** (macOS, Windows, or Linux) on your spare laptop and sign in.
2. Go to **Infrastructure → Home & Spare-Laptop Hosts** and press **Turn this computer into a Hivra Host**.
3. Close the laptop lid and leave it plugged in. It connects automatically over outbound HTTPS (zero router port-forwarding) and appears **Online** in your main Hivra app within seconds.

## 2. Connect T3 Code, Claude Code, Codex, Cursor, Windsurf & Antigravity (1 Click)

1. In Hivra (**Infrastructure → Home & Spare-Laptop Hosts**), press **Connect Coding Agents**.
2. If you have the Hivra Desktop app installed, it immediately authenticates via a 1-time code and registers the `hivra` MCP server + skill inside every detected coding agent on your computer (**T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity**).
3. Restart or reload your coding agent — your paired home laptops and Hivra Cloud computers show up right away.

Then ask your coding agent in plain English:

> "Use Hivra MCP to list my computers and run tests on my spare laptop."

### Exposed MCP tools (11 total)
- `hivra_status` — check CLI config and control plane reachability
- `hivra_discover_lan_hosts` — scan local Wi-Fi via UDP `hivra-lan-v1`
- `hivra_host_power_plan` — inspect OS lid-closed power policy without applying it
- `hivra_pair_lan_host` — pair a discovered LAN host using a single-use HTTPS claim token
- `hivra_list_hosts` — list paired home laptops and cloud connections
- `hivra_exec_on_host` — run any shell command on a paired home laptop over outbound HTTPS
- `hivra_exec_on_computer` — run any command inside a Hivra Cloud gVisor computer
- `hivra_capture_host_screen` — capture a live desktop frame from a paired laptop
- `hivra_list_targets` — list deployment targets
- `hivra_list_computers` — list both Hivra Cloud computers and paired home laptops
- `hivra_connect_hetzner` — connect a Hetzner Cloud API token

## 3. Terminal / Power-User CLI (1:1 Parity with the App)

```bash
# Sign in to Hivra Cloud (or self-host) via browser approval
hivra login --url https://hivra.cloud

# Auto-detect and wire T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity
hivra agents install

# Check which coding agents are detected and connected
hivra agents status

# Turn a spare laptop into a lid-closed Host
hivra host enable --lid-closed

# Run commands on a paired home laptop OR a Hivra Cloud computer
hivra exec "Spare Laptop" "uname -a && docker ps"
hivra exec --computer "my-cloud-box" "uname -a && ls -la"
hivra screen "Spare Laptop" --json
```

## Related
- Self-hosting the Hivra control plane via Docker: `skills/hivra-self-host/SKILL.md`
- Self-host quickstart: `docs/self-host/QUICKSTART.md`
