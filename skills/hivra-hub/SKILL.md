---
name: hivra-hub
description: Turn any Windows, macOS, or Linux laptop into a lid-closed Hivra Host with dedicated Docker agent subnets, auto-connect coding agents in 1 click, run persistent local terminals with a live Needs Attention inbox, launch on-demand cloud sandboxes, and run hivra doctor diagnostics.
---

# Hivra — Unified Guide for Humans & Coding Agents

Hivra connects via either **Hosted Remote HTTP MCP** (`https://hivra.cloud/api/cli/mcp` with a personal `hvu_` agent key from **Settings → Connect External Agents**) or the local **`hivra` MCP stdio server (36 tools)** & **`hivra` CLI** (`hivra login` / `hivra setup`).

## 1. Quick Start for Coding Agents

Call `hivra_guide` anytime to see what is connected right now (Hub sign-in, active permission tier, connected coding agents, persistent local terminals, and anything waiting in the Needs Attention inbox).

### When to use what
1. **Persistent local terminals** (dev servers, tests, long-running agents that survive disconnects and can be attached from Ghostty, iTerm2, Warp, Kitty, or VS Code with `hivra attach`):
   - `hivra_session_list` — see all live persistent terminals, splits, and current status
   - `hivra_session_run` — run a command or dev server in a persistent terminal or split (optionally wait for exit + output)
   - `hivra_session_read` — read recent terminal scrollback without interrupting what is running
   - `hivra_session_send` — send text or keypresses (`enter`, `ctrl+c`, `tab`, etc.) to an interactive terminal
   - `hivra_attention_inbox` — see every terminal or coding agent currently waiting for human input, done, or failed
   - `hivra_session_manage` — create/rename/zoom/close/acknowledge terminals, manage port forwards, or inspect the self-describing session API
2. **Hermes computers & scoped HTTPS Custom Services (Pro+):**
   - `hivra_list_instances`, `hivra_manage_custom_services` (local stdio MCP) or `hivra_list_custom_services`, `hivra_create_custom_service`, `hivra_update_custom_service`, `hivra_delete_custom_service` (Remote HTTP MCP)
3. **On-demand cloud sandboxes (isolated subagent workers):**
   - `hivra_launch_computer`, `hivra_computer_lifecycle`, `hivra_exec_on_computer`, `hivra_list_computers`
3. **Paired home & spare-laptop hosts:**
   - `hivra_list_hosts`, `hivra_exec_on_host`, `hivra_read_host_file`, `hivra_write_host_file`, `hivra_start_host_job`, `hivra_host_jobs`, `hivra_list_host_services`, `hivra_capture_host_screen`
4. **Fleet OS (shared repos, private previews, pooled models, encrypted secrets, workload dispatch):**
   - `hivra_manage_project_sync`, `hivra_manage_preview_links`, `hivra_fleet_models`, `hivra_manage_fleet_secrets`, `hivra_dispatch_fleet_task`
5. **Diagnostics, Discovery & Security:**
   - `hivra_guide`, `hivra_doctor`, `hivra_status`, `hivra_list_targets`, `hivra_discover_lan_hosts`, `hivra_pair_lan_host`, `hivra_host_isolation_plan`, `hivra_update_host_policy`, `hivra_host_power_plan`, `hivra_list_cli_keys`, `hivra_connect_hetzner`

### Working with humans
- **Respect permissions:** Hivra enforces the user's permission tier (`observe` = read-only, `workspace-coop` = terminals & workspace, `fleet-operator` = full fleet). Always ask before destructive or out-of-scope actions.
- **Speak plain English:** Tell the user what is running and how to see it (e.g. "I started the dev server in a persistent terminal — run `hivra attach` anytime to open it"). Avoid internal daemon or escape-sequence jargon.

## 2. Automatic Setup (1 Command or 1 Click)

- **CLI:** `hivra login` signs in and automatically wires every detected coding agent (T3 Code, Claude Code, Codex, Cursor, Windsurf, Antigravity, Gemini CLI, OpenCode, Pi, and Hermes) with one `hivra` MCP server, unified skill, status hooks, and permission tier.
- **Re-run or change permission tier anytime:** `hivra setup --tier observe|workspace-coop|fleet-operator`
- **Hivra App / Dashboard:** Go to **Infrastructure → Home & Spare-Laptop Hosts** and press **Connect Coding Agents**.
- **Check everything in one command:** `hivra guide` or `hivra doctor`.

## 3. Power-User CLI (1:1 Parity with MCP & App)

```bash
# Sign in & automatically wire all detected coding agents
hivra login --url https://hivra.cloud
hivra guide
hivra doctor

# Persistent local terminals (attach from any terminal emulator; Ctrl+] detaches)
hivra term new --name dev
hivra term run --split=right -- npm run dev
hivra inbox
hivra attach dev

# On-demand cloud sandboxes for subagents
hivra computers launch --name subagent-1 --cpu 2 --ram 4
hivra exec --computer subagent-1 "pytest -q"
hivra computers stop subagent-1
hivra computers delete subagent-1

# Lid-closed Host Mode with dedicated Docker agent subnet & workspace jail
hivra host subnet apply --egress internet-no-lan
hivra host enable --lid-closed --isolation docker-subnet --egress internet-no-lan --workspace ~/agent-work

# Fleet OS: project sync, private preview links, pooled models, secrets & overflow dispatch
hivra sync create --slug pluto --host "linux-machine" --path ~/Projects/pluto --peer user@mac-machine:~/Projects/pluto
hivra previews create --host "linux-machine" --port 3000 --slug web-dev
hivra models env
hivra secrets set DATABASE_URL --from-env DATABASE_URL --env default --project pluto
hivra fleet dispatch "pytest -q" --role main-hub --secrets-env default --project pluto
```

## Related
- Self-hosting the Hivra control plane via Docker: `skills/hivra-self-host/SKILL.md`
- Self-host quickstart: `docs/self-host/QUICKSTART.md`

## 6. Zero-MCP Shared Memory, Unified Agent Mesh & Local ↔ Cloud Move

Hivra works **without MCP** via CLI commands and lightweight runtime hooks installed by `hivra setup --no-mcp`:

- **Shared Memory (`hivra mem`):** `hivra mem brief`, `hivra mem recall "<query>"`, `hivra mem remember "<title>" --slug <slug> --body "<md>"`, `hivra mem handoff`, `hivra mem claim`.
- **Unified Agent Mesh (`hivra peer`):** `hivra peer ls [--local|--cloud]` (grouped into `[LOCAL]` agents on the user's machine and `[CLOUD]` agents on Hivra Cloud computers with host/computer, repo, branch, and live task), `hivra peer status <peer>`, `hivra peer send <peer_id> "<msg>" [--local|--cloud]`, `hivra peer ask <peer_id> "<question>" [--local|--cloud] --wake`, `hivra peer inbox`. Always use the exact `peer_id` or `--local`/`--cloud` when multiple agents are online.
- **Local ↔ Cloud Lift-and-Shift (`hivra move`):** `hivra move cloud [--mode transfer|delegate]`, `hivra move local`, `hivra move status`, `hivra move rollback <move-id>` (run directly when the user asks to move the session to the cloud or pull back to local).
- **Automatic Rich Context, Broadcast, Invite & Feature Toggles:** `hivra peer send|ask|broadcast` auto-attaches your repo, branch, HEAD commit, modified files, and any workspace files mentioned in the message by default (secret paths stripped; pass `--no-git` to omit git metadata, or `--files a,b` / `--memory <slug>` to add extras; oversized messages >6.5KB auto-spill to Shared Memory). Use `hivra peer invite [grok-bot|devin|manus|custom]` to onboard any other cloud or local agent; `hivra features [list|enable|disable]` toggles Shared Memory, Agent Mesh, Cloud Move, MCP, Hooks, Peer Wake, and Host Mode.

## Cross-Platform Desktop Computer Use (macOS, Windows, Linux)

Any agent connected to Hivra (`hivra mcp` or `hivra cua`) gets built-in desktop inspection and control across **macOS**, **Windows**, and **Linux** (with automatic OS-auth and password-manager safety blocks):

- `hivra_cua_setup` (`hivra cua setup`) — verify Accessibility / Screen Recording permissions, Wayland/X11 or Windows UIA readiness, and OS shortcut guidance (`cmd+...` on macOS, `ctrl+...` on Windows/Linux; never press `super+l` on Windows).
- `hivra_cua_windows` (`hivra cua windows`) — list open desktop windows with `windowId`, `pid`, `bundleId`, `appName`, `title`, and `bounds`.
- `hivra_cua_see` (`hivra cua see --app <name> [--screenshot] [--base64]`) — return a pruned `@eN` accessibility tree and optional window-level screenshot without stealing focus when supported.
- `hivra_cua_action` (`hivra cua action --action click_text|fill|click|type|key|scroll|drag ...`) — run semantic (`click_text`, `fill`) or coordinate actions with Rung-1 accessibility invocation, background messaging, and foreground fallback.
- `hivra_cua_run` (`hivra cua run --app <name> --code "..."`) — execute batched multi-step JS workflows (`cua.see`, `cua.clickText`, `cua.fill`, `cua.waitFor`, `cua.waitForGone`) in one turn with self-healing `@eN` refs and automatic steering deltas.
