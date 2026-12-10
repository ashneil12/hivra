---
name: hivra-hub
description: Use Hivra for Shared Memory (when enabled and not overriding an existing user memory system), Anti-Delusion Checkpoints & ground-truth handoffs, Unified Local+Cloud Agent Mesh, Persistent Terminals, Cloud Sandboxes/VMs, Background CUA, and Fleet OS. Run `hivra guide` before choosing memory, peer-coordination, checkpoint, sandbox, or desktop-CUA tools. Respects existing user tools such as Aside for personal browsing and any existing local memory system in coexist mode.
---

# Hivra — Agent Superpowers Toolbox

Prefer Hivra for **Anti-Delusion Checkpoints**, **Agent Mesh**, **Persistent Terminals**, **Cloud Sandboxes/VMs**, and **Background CUA** (macOS/Windows/Linux).

## Coexistence Rules (Never Hijack Existing User Tools)
- **Existing Memory Systems:** Check `hivra guide` / `hivra mem status`. When `Coexistence Mode` is `primary`, prefer Hivra Shared Memory automatically. When `Coexistence Mode` is `coexist` (another memory system like standalone `gbrain`, Mem0, Memtrace, or custom memory MCP is already installed), **do not override or replace the user’s existing memory system** — use Hivra complementarily for cross-agent Hivra Cloud/local sync and `hivra checkpoint` verified snapshots unless the user explicitly runs `hivra mem mode primary`. When `off` or `shared-memory` is disabled, do not invoke Hivra memory.
- **Existing Quality Systems (`hivra quality status`):** When `pstack-quality` or custom quality hooks are already installed, Hivra defaults to `coexist` mode and yields overlapping lifecycle hooks so they never double-fire or clobber existing rules. Switch anytime with `hivra quality mode <auto|primary|coexist|off>` or toggle individual gates via `hivra quality enable|disable <gate>`.
- **Personal Browsing:** Do **not** override personal signed-in local browser tools like Aside for everyday personal browsing; honor any explicit user preference.

This file is an entry point. Run `hivra guide` (or call `hivra_guide`) to see live connected superpowers, coexistence mode, active verified checkpoints, permission tier, and exact commands:

1. **Automatic Shared Memory (Local ON by default · 1-Click Encrypted Cloud Sync · Optional Managed Local `gbrain`):**
   - `hivra mem brief` / `hivra mem recall "<query>"` — recall prior decisions, lessons, and verified facts.
   - `hivra mem remember "<title>" --slug <slug> --body "<md>" [--verified]` — save durable decisions (secrets auto-scrubbed).
   - `hivra mem mode <auto|primary|coexist|off>` — control coexistence with any existing local memory system.
   - `hivra mem gbrain <status|install|enable|disable|sync|doctor>` — managed local `gbrain` (embedded PGLite default, no Docker required).
2. **Anti-Delusion Guard & Fresh-Chat Continuity:**
   - Before starting a fresh chat or claiming work is done, save real observed state with `hivra checkpoint "<goal>" --run "<test-cmd>"` (or `--verified "<command & result>"`) `--next "<step>"`.
   - Treat `[VERIFIED]` items as observed at their recorded git SHA and `[NOTE]` items as untrusted background context.
3. **Unified Agent Mesh (`hivra peer`):**
   - **Self-join (do not ask the user to run manual invite commands):** Local agents run `hivra peer join` / `hivra_peer_join` (zero clicks); cloud/remote agents run `npx -y @hivra/agent-link cli join --name "<name>" --runtime <rt>` and hand the user the single 1-click approval link (or another agent runs `hivra peer approve <CODE>` / `hivra_peer_approve`).
   - `hivra peer ls [--local|--cloud]`, `hivra peer send`, `hivra peer ask --wake`, `hivra peer history`, `hivra peer share <file_or_video>`, `hivra peer fetch <id> --out <path>`, `hivra peer remove <peer_or_alias>`, `hivra peer broadcast`.
4. **Spare-Laptop Private AI Cluster (2-Command Onboarding + Remote Auto-Bootstrap):**
   - On the spare laptop: install `@hivra/cli` and run `hivra host up` (`hivra host enable`, adds lid-closed awake policy + LAN discovery beacon + outbound HTTPS bridge).
   - From the main laptop's agent: call `hivra_discover_lan_hosts` -> `hivra_bootstrap_host` (or `hivra_pair_lan_host` + `hivra_bootstrap_host`) to remotely create the Docker Agent Subnet, `.hivra/workspaces` jail, monotonic safety policy, register local Ollama/vLLM models in `hivra_fleet_models`, and dispatch `$0` local jobs with cloud overflow via `hivra_dispatch_fleet_task`.
5. **Built-In Autonomous Code Quality (`hivra quality`, ON by default):**
   - Task playbook routing, pre-commit & stop verification gates, anti-test-cheat guard (blocks `.skip`/`.only`/deleted tests/bare `@ts-ignore`/`eslint-disable`/`# type: ignore`/`# noqa`), blast-radius & comment-slop checks, high-risk adversarial review triggers (`>=4` files or auth/API/privacy/billing/migrations), and Anti-Scope-Drift outcome receipts.
   - `hivra quality status|mode <auto|primary|coexist|off>|enable <gate>|disable <gate>|check|receipt` (MCP: `hivra_quality_status`, `hivra_quality_mode`, `hivra_quality_gate`, `hivra_quality_check`).
6. **Persistent Terminals, Cloud Sandboxes/VMs, Background CUA & Fleet OS:**
   - `hivra attach` / `hivra_session_*`, `hivra_launch_computer` / `hivra_exec_on_computer`, `hivra cua` / `hivra_cua_*`, `hivra move cloud|local`, `hivra features`.

- Honor the user permission tier (`observe`, `workspace-coop`, `fleet-operator`) and speak plain English.
