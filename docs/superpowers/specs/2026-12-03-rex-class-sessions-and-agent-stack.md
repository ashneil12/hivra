# Rex-Class Durable Sessions, Universal Terminal Attach, and Zero-Friction Agent Stack

**Date:** 2026-12-03

**Status:** Proposed design for owner review. Target behavior only; nothing proposed in packages **R1–R7** below is built or authorized to deploy yet. Facts marked **Current** were verified in this repository on 2026-12-03 against branch `integrate_rex_terminal_psychology` (`ba02fb1fe`).

**Authority:** Design only. This document grants no deployment, database, purchase, or live-environment authority beyond what [`VISION.md`](../../../VISION.md) already grants.

**Consistent with:**
- [`VISION.md`](../../../VISION.md)
- [Product architecture](../../PRODUCT-ARCHITECTURE.md)
- [Core experience direction](../../CORE-EXPERIENCE.md)
- [Canonical Agent Computers design](2026-08-24-hivra-agent-computers-design.md)
- [Security model](../../SECURITY-MODEL.md)
- [Computer Contract and attach](2026-09-24-agent-computer-contract-and-attach.md)
- [Home machine outbound connector](2026-09-24-home-machine-outbound-connector.md)
- [Agent run tracing contract](2026-09-22-agent-run-tracing-contract.md)
- [Shared brain and agent network](2026-10-07-shared-brain-and-agent-network.md)

Where this document and the canonical documents above disagree, the canonical documents win.

---

## Reading Rule

- **Current:** verified in this repository on 2026-12-03.
- **Target:** proposed design in this document.
- **Spike:** open engineering question that a package must measure and prove before committing to an implementation detail.

Names such as `hivra-sessiond`, `hivra term`, `hivra attach`, `hivra agent setup`, and `hivra-stack` MCP are **Target** proposals. They do not exist in this repository today.

---

## 1. Executive Goal & Core Psychology

Hivra should deliver **every high-leverage capability and ergonomic habit of Rex** — *without* forcing anyone to switch terminal apps or building a GPU terminal emulator.

Instead of competing on terminal rendering (`libghostty`), Hivra puts the **durable work session** inside every Hivra Computer and enrolled Host, and lets **any terminal** (Hivra Web, HivraMac, Ghostty, iTerm2, Warp, Kitty, Alacritty, VS Code, Windows Terminal) and **any coding agent** (Claude Code, Codex, Gemini CLI, OpenCode, Pi, Hermes) attach to and drive the exact same live session.

The second half of the goal is **zero-friction stack fluency**: the moment a user installs Hivra (on a cloud computer, a home server, or their laptop) and explicitly approves a permission tier, their coding agent *already knows how to use the entire Hivra stack* — terminals, panes, splits, status, resume, file transfer, port previews, computers, hosts, browser, and shared brain — with zero manual copy-pasting of docs, zero stale prompts, and zero wasted discovery tokens.

### The 5 Psychological Shifts Imported from Rex

1. **Durable session over disposable PTY:** Work lives in a server-owned tree (`computer → session → window → block`), never in a browser tab or local window. Closing a laptop, switching from Mac to phone, or swapping from Ghostty to Hivra Web picks up the exact running state and scrollback.
2. **Programs push structured status; humans stop polling tabs:** Programs and agents report `idle | working | blocked | done | failed` (plus *why* and optional parent/child subtask IDs) via standard `OSC 7501`. Hivra surfaces spinners, approval badges, and a cross-computer **Needs Attention** inbox automatically.
3. **Human and agent share the same glass:** Claude Code or Codex does not run invisible subprocesses in a black box. It opens visible panes beside the user (`--split=below`), runs tests, blocks on exit codes, reads scrollback, types into REPLs, and cleans up panes it created.
4. **Restarts are invisible, not destructive:** Reboots, runtime updates, and server upgrades preserve layout *and* safely resume running agent sessions (Claude Code, Codex, Gemini CLI, OpenCode, Pi) via cryptographically verified `OSC 7577` + allowlisted trust rules.
5. **Every machine feels like `localhost`:** Local laptops, home boxes behind NAT (`services/host-connector` + `services/host-relay-worker`), Proxmox VMs, and cloud sandboxes share one CLI, one session protocol, one file-copy/click-to-download flow, and one preview-forwarding verb.

---

## 2. Current State vs Target Gap (Verified in Code)

| Area | **Current** (verified 2026-12-03) | **Target** (this spec) |
|---|---|---|
| Guest terminal persistence | `dashboard/provisioner/hivra-agent-shell` wraps `SLOT 1-8` in private `tmux -L "$socket" -f /dev/null` behind `ttyd` (`:7681` agent, `:7682` box) or sidecar WS (`/_sidecar/api/terminal/ws`). | `hivra-sessiond` owns PTYs, 64 MiB ring scrollback, VT state, `OSC 7501`/`7577`/`133`/`7`/`52`/`8` parsing, and immutable `session/window/block` IDs. |
| Tab & workspace state | `dashboard/src/lib/terminal-workspace-state.ts` persists tabs in browser `localStorage` (`hermes_terminal_workspace_*`); status is strictly `"active" \| "idle"` derived from which React tab is selected (`ShellTerminalWorkspace.tsx`). | Server-authoritative layout + real program states (`idle`, `working`, `blocked`, `done`, `error`) synced across all attached clients + cross-computer Priority Inbox. |
| Reboot / restart resume | `tmux` dies on VM reboot or daemon restart; running Claude Code / Codex / shell tasks do not resume. | `OSC 7577` (HMAC-verified) + declarative trust rules (flag & dir allowlists) + auto-installed agent hooks resume live conversations safely. |
| Agent driving terminals | No standard in-guest `hivra term` CLI; agents cannot split visible panes, wait on exit status, capture pane scrollback, or stream session events. | `hivra term run\|split\|wait\|capture\|send\|send-key\|events\|cp\|forward` injected on `PATH` with `HIVRA_COMPUTER`, `HIVRA_SESSION`, `HIVRA_BLOCK`. |
| Local terminal attach ("BYOT") | Terminal UI lives primarily in browser `TerminalPanel.tsx` / `HivraMac` webview or raw `ssh`. | `hivra attach <computer> [session]` turns Ghostty / iTerm2 / Warp / Kitty / VS Code into a full Rex-class client over SSH or `host-relay-worker`. |
| Agent knowledge of Hivra | Computer Contract (`~/.hivra/computer.json` + contract block, Slice 14) tells a guest agent basic computer facts; local agents outside Hivra have no unified auto-setup. | `hivra agent setup` installs a **thin drift-proof skill pointer** (reads live docs from `hivra skill show` / `hivra api describe`), session-start hook, status/resume hooks, and optional `hivra-stack` MCP — gated by explicit user permission tier. |
| Remote files & previews | Separate file panel (`ManagedSessionFiles.tsx`) and preview plumbing; terminal `file://` links are not click-to-download. | `hivra cp` + clickable `file://` download with executable-file confirmation gate + `hivra forward open\|share\|close` integrated with Hivra preview links. |
| Reconnect & navigation UX | `TerminalPanel.tsx` handles WS/SSE reconnect, RTT sampling, and coarse-pointer mobile key strip, but drops interaction during reconnect and lacks cross-pane history. | Scrollable history while offline/reconnecting with honest reason pill + Retry, resize-without-layout-flash on attach, and browser-style Navigate Back/Forward across panes, sessions, and computers. |

---

## 3. Complete Rex Feature Audit (40 Doc Pages → Hivra Mapping)

Every relevant capability discovered across Rex's full documentation (`superlogical.com/rex/docs/*`, `/vision`, and `/changelog` through 2026-12-03) is classified below as **Adopt**, **Adapt**, or **Skip**.

### 3.1 Adopt Directly (Open Standards & High-Leverage Primitives)

| Rex Capability | Source Spec / Detail | How Hivra Adopts It |
|---|---|---|
| **Program Status Protocol (`OSC 7501`)** | Vendor-neutral escape sequence: `state=idle\|working\|done\|blocked\|error\|clear`, hierarchical `id` (`parent/child`), `kind=permission\|question\|auth`, base64 single-line `msg` & `title` (control chars rejected), `app`, `progress`. Zero heartbeat: `working`/`blocked` auto-clear on process exit or `OSC 133 A` prompt; `done`/`error` persist until user views/types. | Implement full RFC-2119 spec verbatim in `hivra-sessiond` so any upstream tool adopting `OSC 7501` lights up Hivra Web, HivraMac, and mobile notifications automatically. |
| **Program Resume Protocol (`OSC 7577`)** | `pid`, `time`, base64 `argv` (bare command or abs path, no relative paths, no control chars), optional `cwd`, `clear=1`, `need` (forward-compat mandatory keys), trailing 64-hex `mac` (HMAC with per-PTY token). Zero-trust verification + process ancestry check + sandbox non-escape check + declarative flag allowlist. | Implement verbatim in `hivra-sessiond` + ship built-in trust rules for `claude`, `codex`, `gemini`, `opencode`, `pi`, `copilot`, `crush`, plus declarative `detect` rules for non-reporting tools (`nvim`, `htop`, `lazygit`). |
| **Immutable Taxonomy + Target Resolution** | `session` → `window` → `block` + `client`. Permanent prefixed UUIDs (`session:<uuid>`, `block:<uuid>`), mutable labels, deterministic resolution order: full ID → case-insensitive label → 1-based position → unique ≥4-char suffix; exit status `3` on ambiguity (never guesses). | Add `computer` as the top-level parent (`computer → session → window → block`). Support `-s "$HIVRA_BLOCK"` shorthand (block ID resolves its owning session). |
| **Agent-Drivable Terminal CLI** | `new`, `ls`, `run`, `split`, `wait`, `capture` (`--trim`, `--unwrap`, `--format text\|html\|vt`), `send`, `send-key`, `events --json`, `zoom`, `move`, `resize`, `inspect`, `rename`, `--focus=false`, `--keep-open`, `--wait` (propagates child exit code), `--shell=none\|<shell>`, `--interactive`. | Expose as `hivra term <verb>` (with short top-level aliases where unambiguous). Default target comes from `HIVRA_BLOCK` / `HIVRA_SESSION` / `HIVRA_COMPUTER` env vars. |
| **Self-Documenting, Version-Matched Server API** | `api list`, `api describe <method>` (JSON Schema with `additionalProperties: false` + request/response examples + validation notes), `api call <method> <json\|@file\|->`. | Expose `hivra api list\|describe\|call` against both `hivra-sessiond` (per-computer) and Hivra control plane so agents and scripts never use stale schemas. |
| **Drift-Proof Agent Skill + Session-Start Hook** | `skill setup` detects installed agents (`~/.claude`, `~/.codex`, `~/.agents`, env overrides like `CLAUDE_CONFIG_DIR`/`CODEX_HOME`), installs thin skill that reads live docs from the installed binary (`skill show`), injects session-start hook (context + `--session-naming`), idempotent + `--dry-run` + `--project` + `--json`. | Ship `hivra agent setup` covering the **entire Hivra stack** (not just terminals), wired automatically inside Hivra Computers and offered in 1 click for local machines with explicit permission tiers. |
| **Non-Blocking Palette Prompts (`ui.input` / `ui.pick`)** | Scripts/agents pause cleanly to ask a structured text or list-picker question (up to 2,000 items with `title`, `subtitle`, `icon`, `detail`, `multiple`, timeout) in the client's command palette without blocking typing, events, or other panes. | Ship `hivra ui input` / `hivra ui pick` / `hivra ui confirm` backed by Hivra Web + HivraMac command palette and mobile sheet (falling back to TTY prompt if only CLI-attached). |
| **Remote File Copy & Clickable `file://` Downloads** | `cp` over session transport; clicking `file://` in remote terminal downloads with progress + Cancel and prompts before opening executable/code files. | `hivra cp <src> <dst>` across Hivra relay/SSH + clickable `file://` handler in `TerminalPanel.tsx` / `HivraMac` with strict executable confirmation gate. |
| **Session-Scoped Port Forwarding & Sharing** | `forward open`, `forward share`, `forward close` directly from CLI/agents. | `hivra forward open\|share\|close` bridged directly to Hivra's existing authenticated preview-link mechanism (no raw unauthenticated port exposure). |
| **UX Polish from Changelog** | Scrollable history while offline/reconnecting (dimmed + reason pill + Retry); resize-without-flash on multi-device attach; mobile viewing doesn't restore/steal desktop floating windows; Navigate Back / Forward across panes/sessions/hosts (`Cmd+[` / `Cmd+]`). | Build into `TerminalPanel.tsx`, `ShellTerminalWorkspace.tsx`, and `HivraMac` navigation stack. |
| **Zero-Downtime Daemon Upgrades** | Active per-session servers keep running on their started binary until sessions finish; idle auto-started personal servers exit after ~10s; socket activation (`systemd .socket`) starts on demand; explicit `version` vs `server status` mismatch check. | Apply per-account/per-computer lifecycle in `hivra-sessiond` systemd units so upgrading Hivra packages never kills live agent sessions mid-run. |

### 3.2 Adapt for Hivra's Architecture

| Rex Capability | Adaptation for Hivra |
|---|---|
| **Custom Actions & Key Modes (`init.lua`)** | Replace Lua-first config with **declarative JSON/YAML action & key-mode manifests** (typed JSON Schema `args`, command-palette registration, `hivra do <action> key=val`) plus optional executable command handlers in any language. Avoid embedding a custom Lua VM in v1. |
| **Remote Access (SSH + built-in Tailscale)** | Keep Hivra's existing **SSH + pinned host keys + Cloudflare Durable Object outbound relay** (`services/host-relay-worker` + `services/host-connector`) as the universal zero-config path, with optional Tailscale/direct SSH alongside it. Never adopt Rex's temporary "trust caller by network listener / `--allow-anonymous`" shortcut. |
| **Community / Docs MCP (`superlogical`)** | Ship a unified **`hivra-stack` MCP** (local stdio via `hivra mcp serve` or authenticated HTTP) that exposes live Hivra docs, schema introspection, and permission-scoped stack actions — named `hivra-stack` (or `hivra-docs` for read-only) so it does not collide with the `hivra` CLI/skill. |
| **Block Plugins (`com.superlogical.terminal` creator namespace)** | Keep the `creator_name` + typed `block.method` / `block.event` design so future Hivra blocks inside a session window can be `hivra.terminal`, `hivra.browser` (live browser sidecar), `hivra.desktop` (Selkies/Moonlight), or `hivra.log` without rewriting the layout/event engine. |

### 3.3 Explicitly Skip (Non-Goals)

- **No native GPU terminal emulator (`libghostty` / custom Swift/Metal renderer):** Hivra's wedge is *turning any terminal into Rex*, not asking developers to abandon Ghostty, iTerm2, Warp, Kitty, or VS Code.
- **No Lua scripting runtime in v1:** Declarative rules + `hivra api` + `hivra events --json` + any-language scripts/agents cover 95%+ of automation without maintaining a Lua 5.1 compatibility layer.
- **No implicit multi-user shared rootless login server on day one:** Hivra already isolates tenants at the computer/VM/gVisor boundary (`docs/SECURITY-MODEL.md`); `hivra-sessiond` runs per computer / per owner account first.

---

## 4. Architecture Design & Candidate Comparison

Per Hivra's architecture discipline, two structurally distinct shapes were evaluated.

### Shape A (Rejected): `tmux` Wrapper + Client-Side Scraping
Keep `tmux -L` inside `hivra-agent-shell`, wrap `tmux split-window` / `capture-pane` / `send-keys` in shell scripts, and parse escape sequences inside browser `xterm.js`.
- **Why rejected:** `tmux` swallows or mangles custom OSC sequences (`OSC 7501`/`7577`) unless every child uses fragile DCS passthrough; `tmux` lacks immutable UUIDs, per-PTY HMAC tokens for `OSC 7577`, typed event streams, non-fighting multi-device viewports, and zero-heartbeat status records. Furthermore, browser-side parsing breaks whenever the browser tab is closed — destroying the Priority Inbox for background agents.

### Shape B (Chosen): Server-Side `hivra-sessiond` + Universal `hivra` CLI + Drift-Proof Agent Stack
One lightweight, self-contained daemon (`hivra-sessiond`) owns PTYs, VT state, scrollback, `OSC 7501`/`7577`, layout tree, and typed JSON-RPC/WebSocket APIs inside each computer (or enrolled local host). Every UI and terminal is just a thin **client** of `hivra-sessiond`.

```text
                    ┌──────────────────────────────────────────┐
                    │         Hivra Control Plane              │
                    │  • Auth, RBAC, short-lived surface grant │
                    │  • Cross-computer Priority Inbox         │
                    │  • Permission tier policy & audit log    │
                    │  • Outbound Relay (host-relay-worker)    │
                    └───────────▲──────────────────▲───────────┘
                                │                  │
        ┌───────────────────────┘                  └──────────────────────┐
        │ Web / HivraMac / Mobile                                         │ Local Terminal (BYOT)
        │ • TerminalPanel.tsx (xterm.js)                                  │ • Ghostty / iTerm2 / Warp / Kitty / VS Code
        │ • Needs Attention Inbox                                         │ • `hivra attach <computer> [session]`
        │ • Command Palette (ui.input/pick)                               │ • Local Claude Code / Codex + `hivra` CLI/MCP
        └───────────────────────┬──────────────────┬──────────────────────┘
                                │ signed WS / SSH  │ SSH or host-relay-worker
                                ▼                  ▼
              ┌──────────────────────────────────────────────────────┐
              │       Hivra Computer / Enrolled Host                 │
              │  ┌────────────────────────────────────────────────┐  │
              │  │               hivra-sessiond                   │  │
              │  │  • PTY manager + server-side VT + 64MiB ring   │  │
              │  │  • OSC 7501 status store (hierarchical)        │  │
              │  │  • OSC 7577 HMAC resume store + trust rules    │  │
              │  │  • Taxonomy: session → window → block → client │  │
              │  │  • Self-describing JSON-RPC + event stream     │  │
              │  └───────────▲────────────────────────▲───────────┘  │
              │              │ UNIX socket            │ PTY + env    │
              │  ┌───────────┴──────────┐  ┌──────────┴───────────┐  │
              │  │ `hivra` CLI + MCP    │  │ Agent / Shell PTY    │  │
              │  │ • term/cp/forward/ui │  │ • HIVRA_COMPUTER     │  │
              │  │ • api list/describe  │  │ • HIVRA_SESSION      │  │
              │  │ • skill show         │  │ • HIVRA_BLOCK        │  │
              │  └──────────────────────┘  │ • HIVRA_RESUME_TOKEN │  │
              │                            └──────────────────────┘  │
              └──────────────────────────────────────────────────────┘
```

### Why Shape B Wins
1. **Single source of truth:** Closing every browser tab and laptop still delivers `OSC 7501` `blocked`/`done`/`error` events straight to Hivra's Priority Inbox and mobile push.
2. **True BYOT ("turn any terminal into Rex"):** `hivra attach` speaks the same daemon protocol as the web UI. A developer in Ghostty and a teammate watching in Hivra Web see the exact same live block, scrollback, and status.
3. **Locally obvious edits for future contributors:** Protocol parsing (`OSC 7501`/`7577`), trust verification, and layout state live in one daemon package with unit tests, instead of being duplicated across `hivra-agent-shell`, `TerminalPanel.tsx`, and `HivraMac`.

> **Spike S1 (Implementation language for `hivra-sessiond`):** Evaluate **Go** vs **Rust** for `hivra-sessiond` (static single binary for Linux `amd64`/`arm64` + macOS `arm64`/`amd64`, mature VT parser library such as `vt10x`/Ghostty-compatible parser or Rust `alacritty_terminal`/`vte`, low idle RSS < 15 MB per computer, fast startup for socket activation). Decide in Package **R0** before writing **R3**.

---

## 5. Domain Model & Core Contracts

### 5.1 Taxonomy & Identifiers

```ts
export type ComputerId = `computer:${string}`;
export type SessionId  = `session:${string}`;
export type WindowId   = `window:${string}`;
export type BlockId    = `block:${string}`;
export type ClientId   = `client:${string}`;

export type BlockCreator =
  | "hivra.terminal"
  | "hivra.browser"   // future block plugin
  | "hivra.desktop";  // future block plugin

export interface SessionView {
  computer_id: ComputerId;
  session_id: SessionId;
  label: string;
  revision: number; // monotonic; bumped on every structural change
  active_window_id: WindowId;
  windows: WindowNode[];
  clients: ConnectedClient[];
}

export interface BlockSummary {
  block_id: BlockId;
  creator_name: BlockCreator;
  label: string;
  cwd?: string;
  title?: string;
  foreground_process?: { pid: number; name: string; cwd?: string };
  status_records: Record<string, ProgramStatusRecord>; // "" = root record
  resume_state?: {
    program: string;
    cwd?: string;
    trusted: boolean;
    rule?: string;
    untrusted_reason?: string;
    // Note: raw argv is NEVER included in broadcast summaries/events.
  };
}
```

### 5.2 Program Status Protocol (`OSC 7501`) Contract

Exact wire format:
```text
OSC 7501 ; key=value(:key=value)* ST
OSC 7501 ; ? ST   (feature detection)
```

```ts
export type ProgramStatusState = "idle" | "working" | "done" | "blocked" | "error";
export type ProgramBlockedKind = "permission" | "question" | "auth";

export interface ProgramStatusRecord {
  id: string; // "" for root, or "segment(/segment)*", segment = /^[A-Za-z0-9_.+-]{1,32}$/
  state: ProgramStatusState;
  kind?: ProgramBlockedKind; // valid only when state === "blocked"
  app?: string;
  title?: string;            // decoded UTF-8, single line, no C0/C1/DEL control chars
  msg?: string;              // decoded UTF-8, single line, no C0/C1/DEL control chars
  progress?: number;         // 0..100 when present
  updated_at: string;        // ISO-8601 UTC
}
```

**Lifecycle invariants (matching Rex RFC semantics):**
- No heartbeats required.
- `state=clear` deletes the addressed `id` and all descendant records (`id/*`); with empty `id`, clears all records on that block.
- On foreground child exit or shell prompt start (`OSC 133 A`): daemon drops `working` and `blocked` records (and may drop `idle`), while **preserving `done` and `error`** until a human client focuses the block and sends input or explicitly acknowledges it.
- Full terminal reset (`RIS`) clears all records; soft reset (`DECSTR`) preserves them; alternate screen switches do not affect records.
- Malformed base64, control characters (`U+0000..U+001F`, `U+007F..U+009F`), unrecognized `state`, or oversized payloads discard the entire report without partial mutation.

### 5.3 Program Resume Protocol (`OSC 7577`) & Trust Rules Contract

Exact wire format:
```text
OSC 7577 ; pid=<int>:time=<unix_sec>:argv=<b64,b64,...>[:cwd=<b64>][:need=<k1,k2>]:mac=<64-hex> ST
```

- Daemon generates a 32-byte random per-block secret token at PTY creation and exports it to the PTY environment (`HIVRA_RESUME_TOKEN`, plus `REX_RESUME_TOKEN` compatibility alias if `OSC 7577` ecosystem tools look for standard env name — verify exact upstream env variable name during **Spike S2**).
- Daemon computes `HMAC-SHA256(token, body_without_trailing_mac)` and checks `|now - time| <= 300s` **before** parsing anything else.
- Verification checks before marking `trusted: true`:
  1. `pid` exists and belongs to the block's process group / ancestor tree; executable matches `argv[0]` (accounting for runtime wrappers like `node /usr/local/bin/claude`).
  2. Process is **not** running inside an unmodeled nested container/sandbox (resuming directly on the host shell would bypass that sandbox).
  3. Every key named in `need` is implemented by this daemon version.
  4. Command matches a configured **Resume Trust Rule** (built-in or user-defined):
     - `command` prefix matches (e.g. `claude --resume <uuid>`).
     - `cwd` is inside allowed `dir` (if restricted).
     - Every flag is explicitly classified as `keep` (preserved on resume, e.g. `--model`), `drop` (stripped on resume, e.g. `--continue`), or `forbid` (rejects resume of the whole command, e.g. `--print`, or `--dangerously-skip-permissions` if the user disables it). Unlisted flags reject resume (fail closed).

### 5.4 Event Stream Contract

Events emitted by `hivra-sessiond` (`hivra term events --json` -> NDJSON) and selectively forwarded to Hivra Control Plane (metadata only — **never** terminal screen contents, prompts, or resume `argv`):

- **Session events:** `window_created`, `window_closed`, `window_label_changed`, `active_window_changed`, `block_created`, `block_closed`, `session_label_changed`, `session_view_changed`, `client_connected`, `client_disconnected`, `client_connection_changed`.
- **Terminal block events:** `terminal.child_exited`, `terminal.pwd_changed`, `terminal.title_changed`, `terminal.bell`, `terminal.process_changed`, `terminal.desktop_notification`, `terminal.progress_report`, `terminal.clipboard_written`, `terminal.program_status_changed`, `terminal.program_status_removed`, `terminal.program_resume_changed` (no raw `argv`!).
- **Computer / Control-plane events:** `computer.state_changed`, `preview.opened`, `preview.closed`, `approval.requested`, `approval.resolved`.

---

## 6. Zero-Friction "Install Hivra → Agent Knows Everything" Experience

This is the centerpiece user promise: **install Hivra once, grant your chosen permission level once, and Claude Code / Codex / Gemini CLI / OpenCode / Pi / Hermes immediately knows how to operate your entire Hivra stack.**

### 6.1 Two Installation Paths, One Unified Mechanism

1. **Inside every Hivra Computer (automatic at provisioning, extending Computer Contract Slice 14):**
   - When Hivra provisions or updates a computer (`hivra-install-agent.py`), it installs:
     - `hivra` CLI on `PATH` (`/usr/local/bin/hivra`),
     - `hivra-sessiond` systemd unit + socket,
     - The Computer Contract (`~/.hivra/computer.json` + contract block),
     - The thin `hivra` skill + session-start hook + `OSC 7501`/`7577` agent hooks for the computer's installed agent runtime(s), scoped strictly to **that computer's own identity & contract** (respecting `SECURITY-MODEL.md`: a guest computer never gets control-plane admin or neighbor-computer credentials unless explicitly granted via an organization policy).
2. **On the user's own machine (Mac / Linux / Windows — 1-click in HivraMac / installer or `hivra agent setup`):**
   - Discovers installed agents by config dir (`~/.claude`, `~/.codex`, `~/.gemini`, `~/.agents`, `~/.config/opencode`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`) or `PATH`.
   - Presents an explicit, plain-English **Permission Tier** choice before writing any hook or token:

| Tier | What the agent can do automatically | What still requires explicit user approval |
|---|---|---|
| **1. `observe` (read-only)** | List computers/hosts/sessions/blocks, inspect status (`OSC 7501`), read pane scrollback (`capture`), stream events, read docs/schemas (`api describe`). | Any input (`send`), running commands, opening previews, creating/stopping computers. |
| **2. `workspace-coop` (default recommended)** | Everything in `observe` + open/split/rename/close panes it owns, run commands (`term run --wait`), type into panes in the current session, `hivra cp` within allowed workspace dirs, open local/authenticated previews (`forward open`), trigger `ui.input`/`ui.pick` prompts, auto-name sessions (`--session-naming`). | Launching/deleting computers, spending money/capacity, modifying credentials/secrets, accessing *other* computers not explicitly named, opening public/shared links (`forward share`). |
| **3. `fleet-operator` (explicit opt-in)** | Everything in `workspace-coop` across authorized computers & enrolled hosts (start/stop/attach, dispatch cross-computer tasks, sync files, manage previews, query shared brain within B1 grants). | Billing/capacity purchases, destructive computer deletion, credential export, and production promotion (always human-gated via `ui.confirm` / web approval). |

### 6.2 How Agents Stay 100% Up-to-Date Without Prompt Bloat or Drift

Borrowing and extending Rex's smartest design trick:

1. **Thin Skill Pointer (`~/.claude/skills/hivra/SKILL.md`, `~/.agents/skills/hivra/SKILL.md`):**
   - The installed `SKILL.md` is short (~40 lines). It teaches the mental model, target resolution rules, safety rules, and tells the agent to run `hivra skill show` (or `hivra skill show <topic>`) and `hivra api describe <method>` whenever it needs exact verbs or schemas.
   - Because the guide is compiled into the `hivra` binary and served live from the connected daemon/control plane, **upgrading `hivra` instantaneously upgrades every agent's knowledge — never stale, never needs re-setup.**
2. **Zero-Token Session-Start Hook:**
   - Installed cleanly into `~/.claude/settings.json`, `~/.codex/hooks.json` (user approves via `/hooks`), and Gemini/OpenCode/Hermes equivalents without clobbering existing settings.
   - At session start, the hook runs `hivra agent context --compact` (~150 tokens) which injects:
     - Whether the agent is inside a Hivra Computer or local terminal (`HIVRA_COMPUTER`, `HIVRA_SESSION`, `HIVRA_BLOCK`),
     - Current permission tier & scope boundaries,
     - Summary of reachable computers/hosts and any `blocked` sessions needing attention,
     - One-line reminder of `hivra skill show` & `hivra api list`.
   - Result: the agent **immediately knows where it is and what Hivra tools it has** on turn 1, spending near-zero tokens.
3. **Automatic `OSC 7501` Status + `OSC 7577` Resume Hooks:**
   - The same `hivra agent setup` installs lightweight status/resume hooks for Claude Code (Stop / PreToolUse / PermissionRequest / SessionStart), Codex, Gemini CLI, and Pi — so the user immediately gets live tab spinners, "Needs Approval" badges, Priority Inbox items, and reboot-proof conversation resume with zero manual configuration!
4. **Optional Non-Colliding MCP Server (`hivra-stack`):**
   - For agents or IDE hosts (Cursor, Antigravity, Claude Desktop) that prefer MCP over CLI, `hivra agent setup --mcp` registers `hivra-stack` (`hivra mcp serve`, stdio) backed by the exact same permission tier, audit log, and self-describing schema catalog. Named `hivra-stack` so it never collides with the `hivra` CLI or skill name.

### 6.3 Example Workflows (What "Just Works" After Installing Hivra)

- *"Run the test suite in a split beside me, wait for it, and fix what fails."*
  → Agent runs `hivra term run --split=below --label tests --wait -- npm test`, captures failures via `hivra term capture -b tests --trim`, patches code, re-runs, and closes the pane it opened.
- *"Start the dev server in another tab and give me a preview link when it's listening."*
  → Agent runs `hivra term run --focus=false --label web -- npm run dev`, watches output until ready, runs `hivra forward open 3000`, returns the authenticated preview URL.
- *"Check all my running Hivra computers — which agents are waiting on me?"*
  → Agent runs `hivra inbox --json` (reads live `OSC 7501` `blocked`/`done`/`error` records across computers) and presents the exact questions/approvals.
- *"Move this build onto my Hetzner box and tail the logs in a right split."*
  → Agent checks permission tier (asks confirmation via `hivra ui confirm` if crossing computer boundary), syncs workspace, spawns the remote block via `hivra -C hetzner-dev term run ...`, and opens a live view in the user's attached terminal or Hivra Web.

---

## 7. Universal "Turn Any Terminal Into Rex" (`hivra attach`)

A developer should never have to give up Ghostty, iTerm2, Warp, Kitty, Alacritty, or VS Code's integrated terminal to get Rex's persistence, remote speed, status, and agent co-piloting.

### How `hivra attach` Works

```sh
hivra attach                      # interactive picker of computers & sessions
hivra attach my-box               # attach to default/last session on my-box
hivra attach my-box api           # attach directly to session labeled "api"
hivra attach --local work         # turn a local terminal session into a durable Rex-class session
```

1. **Transport reuse:**
   - **Local machine:** connects to `$XDG_RUNTIME_DIR/hivra/sessiond.sock` (auto-starting a personal `hivra-sessiond` that stops ~10s after last session/client closes).
   - **Direct SSH / LAN host:** connects over user's SSH (`ssh2` / system `ssh` with Hivra pinned host keys) to the remote `hivra-sessiond` socket.
   - **Home/office machine behind NAT:** connects through Hivra's existing Cloudflare Durable Object byte relay (`services/host-relay-worker` + `services/host-connector`) using a short-lived signed client ticket (≤ 120s, single-use `jti`, end-to-end SSH preserved).
   - **Hivra Cloud / Proxmox / gVisor computer:** connects via short-lived surface-bound grant (`docs/SECURITY-MODEL.md`, ≤ 5 min expiry) over authenticated WebSocket/SSH tunnel.
2. **Terminal-native feel (fixing `tmux` papercuts):**
   - Native local scrollback sync (or clean mouse/trackpad scroll + Shift+drag selection), native clipboard (`OSC 52`), truecolor + Kitty keyboard protocol passthrough, and **resize-without-flash** (server renders at attaching client's dimensions before flushing frame).
   - Lightweight optional status line or terminal title integration (`OSC 0/2`) reflecting active `OSC 7501` statuses of sibling windows/blocks in the session, plus prefix/key-mode switcher (`Ctrl+Space` or configurable key mode) to hop tabs/splits/sessions or invoke `hivra` command palette right inside any terminal.
   - **Multi-client viewport independence:** attaching from an iPhone or small terminal never shrinks or hijacks a desktop client's layout; each client tracks its own active window/pane view while sharing the live PTY stream.
3. **Browser & HivraMac parity (`TerminalPanel.tsx`, `ShellTerminalWorkspace.tsx`, `HivraMac`):**
   - Web and HivraMac connect to the exact same `hivra-sessiond` WebSocket protocol (replacing fixed `SLOT 1-8` `ttyd`/`tmux` plumbing).
   - Adds:
     - **Tab status indicators:** subtle spinner (`working`), amber dot + tooltip (`blocked: permission/question/auth`), green dot (`done`), red dot (`error`), cleared on focus + interaction.
     - **Cross-computer Needs Attention Inbox:** global header pill / sidebar view aggregating every `blocked` / `done` / `error` record across all running computers and local sessions, with 1-click jump straight to the exact block.
     - **Offline / Reconnect scrollability:** on disconnect, dim canvas with explicit reason pill + Retry button while keeping full scrollback readable.
     - **Navigate Back / Forward:** history stack across `(computer_id, session_id, window_id, block_id)` bound to `Cmd+[` / `Cmd+]` (or `Alt+Left` / `Alt+Right`).
     - **Command Palette Prompts (`ui.input` / `ui.pick` / `ui.confirm`):** renders non-blocking modals in Hivra Web / HivraMac when a script or agent requests input.

---

## 8. Security & Threat Model

Inherits all trust boundaries from [`docs/SECURITY-MODEL.md`](../../SECURITY-MODEL.md) and [`2026-09-24-agent-computer-contract-and-attach.md`](2026-09-24-agent-computer-contract-and-attach.md).

| ID | Threat | Mitigation | Verification / Gate |
|---|---|---|---|
| **T1** | Untrusted program output (e.g. `cat evil.log`, `curl` output, malicious repo README) injects a forged `OSC 7577` resume command so the daemon executes arbitrary code on restart. | Every PTY gets a unique 32-byte random `HIVRA_RESUME_TOKEN`; `OSC 7577` reports MUST end with a valid `HMAC-SHA256` + fresh `time` (±300s). Additionally, daemon verifies `pid` ancestry, binary identity, and declarative flag/dir allowlist. Fail closed on any mismatch. | Unit tests with forged MAC, stale timestamp, mismatched PID, disallowed flag, and unlisted flag — all rejected and record cleared. |
| **T2** | A program inside a nested sandbox/container emits a valid `OSC 7577` report; on restart, `hivra-sessiond` executes it outside the sandbox. | Daemon inspects process hierarchy / namespace (`pid` must be a direct child of the PTY shell, not nested under a sandbox/container wrapper). Rejects reports whose owner is inside a foreign namespace or non-shell wrapper. | Integration test running a reporting binary under `unshare` / `bwrap` / `docker` — marked `untrusted_reason="sandboxed"`, never auto-resumed. |
| **T3** | Resume `argv` contains secrets (API keys, tokens passed as CLI flags) and leaks to event subscribers or control plane logs. | `terminal.program_resume_changed` and `BlockSummary` NEVER include raw `argv`. Only a privileged local-owner method reads stored commands, and control-plane sync receives status/metadata only (never `argv`, prompts, or scrollback). | Contract test asserting serialized event payloads & control-plane telemetry contain zero `argv` fields. |
| **T4** | Malicious output injects spoofed `OSC 7501` status with terminal escape sequences or fake approval prompts (`msg` containing newlines/ANSI). | Strict RFC parser rejects any base64 decode failure, any C0/C1/DEL control character (`U+0000..U+001F`, `U+007F..U+009F`), invalid `id` segments, or oversized payloads (> 4 KiB). UI renders `title`/`msg` strictly as plain text and labels it as *program-reported* (never Hivra system auth). | Fuzz/unit test suite for malformed `OSC 7501` inputs + React XSS/plain-text rendering test. |
| **T5** | Compromised guest computer tries to use installed `hivra` CLI/skill to control sibling computers or the user's local machine. | Guest `hivra` credentials are strictly computer-scoped (`computer_id`-bound). Cross-computer actions live only on the user's local/control-plane credential and require explicit `fleet-operator` tier + policy check on every call. | Cross-computer authz test: guest token attempting `computer B` or `hosts list` returns HTTP 403. |
| **T6** | Silent agent escalation — installing Hivra silently gives an agent destructive shell or spending authority. | `hivra agent setup` requires explicit user selection of permission tier (`observe` / `workspace-coop` / `fleet-operator`), supports `--dry-run`, never modifies settings without consent, and Codex/Claude respect native hook trust gates. Destructive/spend actions always require interactive confirmation. | CLI test verifying non-interactive run without explicit `--tier` refuses to install mutating permissions. |
| **T7** | Remote `file://` click downloads and auto-executes a script/binary from an untrusted repo or compromised box. | Clicking `file://` downloads into a quarantined host-scoped folder with progress + Cancel; files with executable bit or executable/script extensions MUST prompt an explicit confirmation dialog before opening and never auto-run. | UI test asserting `.sh`, `.command`, `.app`, `.exe`, `.dmg`, `.py`, `.js` trigger confirmation gate before open. |
| **T8** | Terminal WebSocket or relay ticket replay / cross-computer reuse / URL leakage. | Short-lived tickets (≤ 90s WS attach / ≤ 120s relay / ≤ 5 min surface grant), single-use `jti`, strictly bound to `(user_id, computer_id, surface, audience)`. Tickets sent via subprotocol/header or one-time exchange, never logged or persisted in browser history. | Existing `sidecar-web-terminal` + `host-relay-worker` security tests extended to `hivra-sessiond` routes. |

---

## 9. Phased Implementation Plan (Packages R0–R7)

Ordered to deliver **visible user value on Canary first** while building cleanly toward full `hivra-sessiond` and BYOT `hivra attach`.

| Pkg | Scope & Deliverable | Key Files (Current → Target) | Estimate | Dependencies |
|---|---|---|---|---|
| **R0** | **Protocol & Daemon Spike:** Pick Go vs Rust for `hivra-sessiond` (`Spike S1`), verify upstream `OSC 7577` env-token convention (`Spike S2`), and freeze shared JSON Schemas (`contracts/session-protocol-v1.json`). | `contracts/`, `docs/superpowers/specs/` | ~0.5 day | Owner sign-off |
| **R1** | **`OSC 7501` Status + Needs Attention UI (Fast Win):** Parse `OSC 7501` in sidecar/terminal bridge, upgrade `TerminalWorkspaceTabStatus` beyond `"active"\|"idle"`, add live tab spinners/badges in `ShellTerminalWorkspace.tsx`, add cross-computer **Needs Attention** inbox in dashboard + HivraMac, and ship `OSC 7501` hooks for Claude Code & Codex inside guest computers. | `dashboard/src/lib/terminal-workspace-state.ts`, `dashboard/src/components/ShellTerminalWorkspace.tsx`, `dashboard/src/components/TerminalPanel.tsx`, `dashboard/provisioner/` | ~2 days | R0 (schema) |
| **R2** | **Zero-Friction Agent Stack Setup (`hivra agent setup`):** Ship unified `hivra` CLI wrapper (`skill show`, `api list/describe/call`, `agent setup`, `agent context --compact`), permission-tier selector (`observe` / `workspace-coop` / `fleet-operator`), thin drift-proof skills + session-start hooks for Claude Code, Codex, Gemini CLI, OpenCode, Pi, Hermes, plus optional `hivra-stack` MCP. Wire auto-setup into guest computer provisioning alongside Computer Contract. | `packages/hivra-cli/` (new), `dashboard/provisioner/hivra-install-agent.py`, `agent-overlay/` | ~3 days | R0 |
| **R3** | **Core `hivra-sessiond` Daemon (Replaces Raw `tmux`):** Single static binary owning PTYs, server-side VT, 64 MiB scrollback ring, immutable `session → window → block` taxonomy, typed JSON-RPC/WS API, `events --json`, and systemd socket activation + zero-downtime upgrade lifecycle. Replace `tmux -L` in `hivra-agent-shell` behind a feature flag. | `services/hivra-sessiond/` (new), `dashboard/provisioner/hivra-agent-shell`, `dashboard/src/app/api/instances/[id]/terminal/` | ~5–7 days | R0 |
| **R4** | **Agent-Drivable Terminal Verbs + `OSC 7577` Program Resume:** Add `hivra term new\|ls\|run\|split\|wait\|capture\|send\|send-key\|zoom\|move\|resize\|events` and full `OSC 7577` HMAC verification + built-in trust rules (`claude`, `codex`, `gemini`, `opencode`, `pi`, `copilot`, `crush`) + declarative `detect` rules. | `services/hivra-sessiond/`, `packages/hivra-cli/` | ~3–4 days | R2, R3 |
| **R5** | **Universal BYOT `hivra attach` + `hivra cp` + `hivra forward`:** Let any local terminal (Ghostty, iTerm2, Warp, Kitty, Alacritty, VS Code) attach to local, SSH, cloud, or outbound-relayed (`host-relay-worker`) `hivra-sessiond` sessions with native scrollback, resize-without-flash, multi-client viewport independence, file copy, and preview link forwarding. | `packages/hivra-cli/`, `services/host-connector/`, `services/host-relay-worker/` | ~3–4 days | R3 |
| **R6** | **Palette Prompts (`ui.input`/`ui.pick`/`ui.confirm`) + Terminal UX Polish:** Non-blocking command palette prompts in Hivra Web & HivraMac, scrollable offline/reconnecting terminal view, clickable `file://` remote downloads with executable gate, and Navigate Back/Forward across panes/sessions/computers. | `dashboard/src/components/TerminalPanel.tsx`, `dashboard/src/components/ShellTerminalWorkspace.tsx`, `apps/macos/HivraMac/` | ~3 days | R1, R3 |
| **R7** | **Declarative Custom Actions & Key Modes:** JSON/YAML action manifests (`name`, `title`, JSON Schema `args`, command handler) + key modes (`resize`, `navigate`) callable from palette, keyboard, or `hivra do <action>`. | `packages/hivra-cli/`, `dashboard/src/`, `apps/macos/HivraMac/` | ~2 days | R6 |

---

## 10. Acceptance Gates (What Proves Each Package Works)

- **AC-R1 (Status & Inbox):** Running Claude Code inside a Canary computer triggers `working` spinner while running tools, `blocked (permission)` badge + Needs Attention entry when awaiting approval, and `done` persisting across prompt return until viewed — verified in browser with zero heartbeats.
- **AC-R2 (Agent Stack Fluency):** Fresh local install + `hivra agent setup` (selecting `workspace-coop`) detects Claude Code / Codex, installs thin skill + hook, and on a fresh session the agent knows its `HIVRA_*` context on turn 1 without manual prompting, passes `hivra api describe` self-discovery, and is blocked (403 / confirmation) when attempting an out-of-tier action.
- **AC-R3 (Session Durability):** Detaching browser and killing client leaves running build intact with 64 MiB scrollback; reconnecting from a second viewport renders cleanly without flashing desktop line-wraps; upgrading `hivra-sessiond` package does not kill an active session.
- **AC-R4 (Reboot Resume & Security):** Rebooting a disposable Canary computer automatically restores layout *and* resumes an active Claude Code conversation with allowlisted flags (`--model`) while dropping `--continue`. Forged `OSC 7577` MAC, stale timestamp, sandboxed child, and unlisted flag are all rejected (T1–T3).
- **AC-R5 (BYOT Attach):** `hivra attach <computer>` from local Ghostty/iTerm2 attaches to the exact same live session open in Hivra Web over both direct SSH and `host-relay-worker`; typing or splitting in either client syncs live to the other; `hivra cp` and `hivra forward open` succeed end-to-end.
- **AC-R6 (Palette & Offline UX):** An agent calling `hivra ui pick` surfaces a non-blocking picker in Hivra Web while other panes stay interactive; severing network keeps scrollback scrollable with honest status pill; clicking a remote `file://.../run.sh` prompts before opening (T7).

---

## 11. Owner Decisions Needed Before Implementation Starts

1. **Daemon implementation language (`Spike S1`):** Prefer **Go** (fastest single-binary build, easy PTY/SSH/WebSocket stdlib ecosystem, same family as Rex Server) or **Rust** (strict memory safety, `alacritty_terminal` VT engine)? *Recommendation: Go for speed to ship R3 unless you want Rust shared with future native clients.*
2. **First build slice:** Start with **R1 (`OSC 7501` live status + Needs Attention inbox on existing terminals, ~2 days)** or **R2 (`hivra agent setup` unified CLI + drift-proof agent skill/hooks so Claude Code immediately knows the whole Hivra stack, ~3 days)** — or run **R1 + R2 in parallel**?
3. **Default local permission tier in `hivra agent setup`:** Confirm **`workspace-coop`** as the recommended default (read + manage own panes/files/previews; human confirmation required for cross-computer, spend, secrets, or destructive actions).
4. **Hivra CLI distribution name:** Confirm **`hivra`** as the single user-facing binary name (`brew install hivra` / `curl ... | sh` / `npx` / guest preinstall) and **`hivra-stack`** as the optional MCP server name.
