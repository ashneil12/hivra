---
name: hivra-hub
description: Turn any Windows, macOS, or Linux laptop into a lid-closed Hivra Host with dedicated Docker agent subnets, auto-connect T3 Code / Claude Code / Codex / Cursor / Windsurf / Antigravity in 1 click, launch on-demand cloud sandboxes, run isolated commands/files/background jobs/services, and run hivra doctor diagnostics.
---

# Hivra Hub — Agent Sandboxes, Isolated Spare-Laptop Hosts & Coding-Agent MCP

## 1. Turn Any Spare Laptop into an Isolated Hivra Host (1 Button)

1. Install and open the **Hivra app** (macOS, Windows, or Linux) on your spare laptop and sign in.
2. Go to **Infrastructure → Home & Spare-Laptop Hosts** and press **Turn this computer into a Hivra Host**.
3. Open **Customize** to enable **Docker Agent Subnet** isolation (auto-picks a non-colliding RFC1918 `/24` subnet, blocks LAN/metadata egress, drops Linux capabilities, read-only rootfs, non-root user) and set a **Workspace Jail** directory.
4. Close the laptop lid and leave it plugged in. It connects automatically over outbound HTTPS (zero router port-forwarding) and surfaces its GPU, local AI runtimes (Ollama, LM Studio, vLLM), and dev CLIs automatically.

## 2. Connect T3 Code, Claude Code, Codex, Cursor, Windsurf & Antigravity (1 Click)

1. In Hivra (**Infrastructure → Home & Spare-Laptop Hosts**), press **Connect Coding Agents**.
2. Hivra authenticates via a 1-time code and wires the **22-tool** `hivra` stdio MCP server + skill into every detected coding agent (**T3 Code, Claude Code, Codex, Cursor, Windsurf, and Antigravity**).
3. Run `hivra doctor` anytime to verify auth, active scopes, coding-agent MCP configs, Docker subnet health, local AI runtimes, and paired hosts.

### Exposed MCP tools (27 total)

**Fleet OS — Shared Projects, Previews, Model Gateway, Secrets & Overflow Dispatch**
- `hivra_manage_project_sync` — manage shared project folders synced across computers via Mutagen (`list`, `create`, `sync_now`, `pause`, `resume`, `delete`)
- `hivra_manage_preview_links` — inspect Tailscale tailnet status and create/list/delete owner-authenticated Private Preview Links for local host ports
- `hivra_fleet_models` — list pooled Fleet Model Gateway accounts & failover cooldowns, register local Ollama/vLLM hosts, or send routed completions
- `hivra_manage_fleet_secrets` — audit encrypted Fleet Secrets metadata (never returns raw values); pass `secretsEnv` to exec/jobs/dispatch for zero-disk injection
- `hivra_dispatch_fleet_task` — manage pinned network services & NAS shares, check health, or dispatch workloads to the best matching online host with automatic Hivra Cloud overflow

**Diagnostics & Discovery**
- `hivra_doctor` — end-to-end health check (Hub auth & scopes, fleet, 6 coding agents, Docker subnet, GPU/Ollama/LM Studio/vLLM)
- `hivra_status` — check CLI config and control plane reachability
- `hivra_list_computers` — list both Hivra Cloud gVisor computers and paired home laptops
- `hivra_list_hosts` — list paired home laptops (with GPU, local AI models, isolation settings) and cloud connections
- `hivra_list_targets` — list deployment targets
- `hivra_discover_lan_hosts` — scan local Wi-Fi via UDP `hivra-lan-v1`
- `hivra_pair_lan_host` — pair a discovered LAN host using a single-use HTTPS claim token

**On-Demand Cloud Sandboxes (Subagent Workers)**
- `hivra_launch_computer` — spin up a fresh Hivra Cloud gVisor Linux sandbox (custom name, CPU, RAM, target)
- `hivra_computer_lifecycle` — inspect, start, stop, resize, or delete a Hivra Cloud computer
- `hivra_exec_on_computer` — run shell commands directly inside a Hivra Cloud gVisor computer

**Paired Home & Spare-Laptop Hosts (Isolated Execution, Files, Jobs, Services, Screen)**
- `hivra_exec_on_host` — run commands on a paired laptop (honors `allowAgents`, Docker agent subnet, and workspace jail)
- `hivra_read_host_file` — read a file inside a paired host's workspace jail (256 KB cap)
- `hivra_write_host_file` — atomically write a file inside a paired host's workspace jail (256 KB cap)
- `hivra_start_host_job` — launch a long-running async background job in a detached process group / named Docker container
- `hivra_host_jobs` — list background jobs, tail stdout/stderr logs, or kill a running job cleanly
- `hivra_list_host_services` — discover listening TCP ports & AI/dev servers (Ollama, LM Studio, vLLM, Next.js, Vite, Postgres, Redis)
- `hivra_capture_host_screen` — capture a live desktop frame from a paired laptop

**Security, Subnets & Governance**
- `hivra_host_isolation_plan` — plan a non-colliding Docker agent subnet and LAN-blocking firewall commands without running them
- `hivra_update_host_policy` — tighten host security (pause agents, enable Docker subnet/offline mode)
- `hivra_host_power_plan` — inspect OS lid-closed power policy without applying it
- `hivra_list_cli_keys` — audit active coding-agent keys and scopes
- `hivra_connect_hetzner` — connect a Hetzner Cloud API token from an env var name

## 3. Terminal / Power-User CLI (1:1 Parity with the App)

```bash
# Sign in via browser approval (PKCE) & verify setup
hivra login --url https://hivra.cloud
hivra agents install
hivra doctor

# Spin up and manage on-demand cloud sandboxes for subagents
hivra computers launch --name subagent-1 --cpu 2 --ram 4
hivra exec --computer subagent-1 "pytest -q"
hivra computers stop subagent-1
hivra computers delete subagent-1

# Enable lid-closed Host Mode with dedicated Docker agent subnet & workspace jail
hivra host subnet apply --egress internet-no-lan
hivra host enable --lid-closed --isolation docker-subnet --egress internet-no-lan --workspace ~/agent-work

# Transfer files, run async background jobs, and discover local AI/dev services
hivra files write "Spare Laptop" ./hello.txt app/hello.txt
hivra files read "Spare Laptop" app/hello.txt
hivra jobs start "Spare Laptop" "npm run dev"
hivra jobs list "Spare Laptop"
hivra jobs logs "Spare Laptop" job-xxxx --tail 100
hivra jobs kill "Spare Laptop" job-xxxx
hivra services "Spare Laptop"

# Fleet OS: Mutagen project sync, Private Preview Links, Model Gateway, Fleet Secrets & Overflow Dispatch
hivra sync create --slug pluto --host "linux-machine" --path ~/Projects/pluto --peer ash@mac-machine:~/Projects/pluto
hivra previews create --host "linux-machine" --port 3000 --slug web-dev
hivra tailnet status
hivra models env
hivra secrets set DATABASE_URL --from-env DATABASE_URL --env default --project pluto
hivra fleet dispatch "pytest -q" --role main-hub --secrets-env default --project pluto

# Audit or revoke your CLI/agent key
hivra auth keys
hivra auth revoke <your-key-id>
```

## Related
- Self-hosting the Hivra control plane via Docker: `skills/hivra-self-host/SKILL.md`
- Self-host quickstart: `docs/self-host/QUICKSTART.md`
