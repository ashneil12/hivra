# Token-holder free agents and 5-rung tier ladder

**Date:** 2026-12-01

**Status:** Proposed design for owner review. Target behavior only; nothing new in
this document is shipped, deployed, or authorized to start without owner
approval.

**Authority:** This document is docs-only. It grants no execution, spend,
deployment, or production-promotion authority beyond what
[`VISION.md`](../../../VISION.md) already grants.

**Consistent with:** [`VISION.md`](../../../VISION.md),
[the product architecture](../../PRODUCT-ARCHITECTURE.md),
[`TOKENOMICS.md`](../../../TOKENOMICS.md),
[the token geo-policy](../../token/TOKEN-GEO-POLICY.md),
[the open-source boundary](../../OPEN-SOURCE-BOUNDARY.md),
[the home-machine outbound connector spec](2026-09-24-home-machine-outbound-connector.md),
[the shared brain and agent network spec](2026-10-07-shared-brain-and-agent-network.md),
[agent-computer links](2026-10-19-agent-computer-links.md), and
[the earlier Lite cloud agent plan](../../plans/free-cloud-agent.md). Where this
document and `VISION.md` or `TOKENOMICS.md` disagree, those documents win.

## Reading rule

- **Current** means verified in this repository on `canary` (`2d756fdee`) on
  2026-12-01.
- **Target** means proposed in this specification and not yet implemented or
  deployed.

---

## 1. Summary

Hivra's Free plan closed to new sign-ups on 2026-11-19
([`free-plan-closure.ts`](../../../dashboard/src/lib/billing/free-plan-closure.ts)),
and hold-to-qualify VM tiers on `canary` start at **$299** (Pro) and **$599**
(Power). That leaves a wide gap between zero access and `$299` while Hivra
already has three near-zero-idle Cloudflare Workers built on `canary`:
`services/lite-agent-worker`, `services/memory-worker`, and
`services/host-relay-worker`.

This spec defines:

1. **A Personal Agent vs. Work Agent split.** Lightweight **Personal Agents**
   live inside Hivra's main dashboard (Option A) on Cloudflare Durable Objects
   (`$0` idle), using a **Grokbot-style non-blocking coordinator**,
   **Agentlas-One / Meta-Muse style multi-bubble replies**, Telegram/WhatsApp
   channels, and Hivra's **UniiChat + OptMem shared memory**
   (`services/memory-worker`). Heavy **Work Agents / Team Hubs** (Nuphos, Rerun,
   Codex, Claude Code, desktops) stay on real compute — either the user's own
   machine via Home-Machine Relay or Hivra Cloud VMs — and share the same memory
   with the Personal Agent.
2. **A 5-rung pricing, token-holder, and capacity ladder:** unlimited-seat
   zero-COGS entry rungs (**`$5` Starter**, **`$25` Builder**) feeding into
   box-capped VM rungs (**`$299` Pro**, **`$599` Power**, and **`$99/mo` /
   `$749/yr` `$HIVRA` / `$3,000+` hold Command**). On **128 GB** boxes, each
   fresh box predictably unlocks **`5` Pro, `5` Power, and `2` Command** holder
   seats (`6` Command spots initially).

---

## 2. Current vs. target inventory

### Current (verified on `canary`, `2d756fdee`)

| Subsystem | Location on `canary` | Current state |
| --- | --- | --- |
| **Lite cloud agent Worker** | [`services/lite-agent-worker/README.md`](../../../services/lite-agent-worker/README.md), `services/lite-agent-worker/src/index.ts` | Built, preview, gated by `NEXT_PUBLIC_HIVRA_FREE_CLOUD_AGENT=1`. `LiteAccount` + `LiteAgent` Durable Objects with SQLite (modeled on Apache-2.0 `AlwaysHungrie/salts-agent`, Hivra-authored code). Supports `LITE_MODELS` fallback, `LITE_DAILY_MESSAGES` (default 20/day), `ownKey` BYOK, 100 flat memory notes (`remember`/`forget`), and Canary managed-credits QA lane. No Telegram/WhatsApp, no multi-bubble pacing, no async subagent worker, no token-holder gating. |
| **Embedded Lite agent UI & proxy** | [`dashboard/src/app/dashboard/free-agent/page.tsx`](../../../dashboard/src/app/dashboard/free-agent/page.tsx), [`dashboard/src/components/lite-agent/LiteAgentApp.tsx`](../../../dashboard/src/components/lite-agent/LiteAgentApp.tsx), [`dashboard/src/app/api/lite-agents/[...path]/route.ts`](../../../dashboard/src/app/api/lite-agents/%5B...path%5D/route.ts) | Embedded inside Hivra's Next.js dashboard using Clerk auth and HMAC-SHA256 signing (`LITE_AGENT_SECRET`). Single-bubble synchronous request/response chat. |
| **Portable OptMem / UniiChat memory Worker** | [`services/memory-worker/README.md`](../../../services/memory-worker/README.md), `services/memory-worker/src/index.ts`, `dashboard/src/lib/memory/` | Built, not linked from any product surface yet. One Cloudflare DO with SQLite per person; hierarchical binary-tree summaries (`wake`, `remember`, `zoom`, `summarize`, `recall`, `profile`, `forget`, `export`), SQLite FTS5 + Workers AI `bge-m3` hybrid search, reachable over `/mcp` and `/v1/*` with signed `MEMORY_SECRET` keys. |
| **Home-Machine Relay** | [outbound connector spec](2026-09-24-home-machine-outbound-connector.md), `services/host-relay-worker/`, `services/host-connector/`, `dashboard/src/lib/infrastructure/host-relay.ts` | Built and unit-tested locally (#87, #95). Cloudflare Durable Object WebSocket Hibernation byte relay piping end-to-end SSH to `127.0.0.1:22`. Not yet deployed to Canary or wired into "At home" enrollment UI. |
| **Holder tiers & seat caps** | [`dashboard/src/lib/billing/holder-tier-terms.ts`](../../../dashboard/src/lib/billing/holder-tier-terms.ts), [`dashboard/src/lib/subscription/plans.ts`](../../../dashboard/src/lib/subscription/plans.ts), [`dashboard/src/lib/subscription/agent-slots.ts`](../../../dashboard/src/lib/subscription/agent-slots.ts) | Pro (`$9.99/mo`, `$79/yr` card, `$49/yr` token, `$299` hold, `2 vCPU / 4 GB`, 3 agents) and Power (`$19.99/mo`, `$149/yr` card, `$99/yr` token, `$599` hold, `4 vCPU / 8 GB`, 5 agents) with reserved-seat admission (`waitlisted` / `admitted`) and per-seat idle policy. `command` is internal-only at `$49/mo` (`8 vCPU / 16 GB`, 8 agents). |
| **Free plan closure & GB geo-gate** | [`dashboard/src/lib/billing/free-plan-closure.ts`](../../../dashboard/src/lib/billing/free-plan-closure.ts), [token geo-policy](../../token/TOKEN-GEO-POLICY.md) | New sign-ups require a paid plan or 7-day trial. UK (`GB`) is server-blocked on all new token promotions and token-tier qualifications. |

### Target (proposed in this spec)

- New **`starter` (`$5` hold)** and **`builder` (`$25` hold)** unlimited-seat
  token tiers.
- Evolution of `services/lite-agent-worker` + `LiteAgentApp.tsx` into the
  embedded **Personal Agent** (non-blocking coordinator, multi-bubble replies,
  Telegram/WhatsApp channels, wired to `services/memory-worker`).
- Rollout of **Home-Machine Relay**, **Community Fleets**, **1-Click Agent
  Packs**, and third-party Work catalog runtimes (**Nuphos**, **Rerun**) at
  Builder+.
- Upgrade of **`command`** from internal `$49/mo` to **`$99/mo` (`16 vCPU /
  32 GB`, `max 8 vCPU / 16 GB` per VM)** with a strictly box-capped **`$3,000+`**
  hold tier (`1–2` seats per fresh SYS box).

---

## 3. Product split: Personal Agent vs. Work Agent (Target)

### 3.1 Personal Agent — embedded in Hivra dashboard (Option A)

Evolves `dashboard/src/app/dashboard/free-agent/page.tsx`,
`dashboard/src/components/lite-agent/LiteAgentApp.tsx`,
`dashboard/src/app/api/lite-agents/[...path]/route.ts`, and
`services/lite-agent-worker/`.

- **Surface:** Embedded inside Hivra's Next.js dashboard (reusing Clerk auth,
  billing/wallet context, and the Launch upgrade path). No separate auth domain
  or fourth lifecycle lane; labeled honestly as a lightweight **Cloud Worker
  Agent** rather than an isolated Linux Agent Computer.
- **Keep it 1-to-1 and uncluttered:** No team task board or multi-agent "Work
  Mode" crammed into the Personal Agent chat. Users get a Grokbot-style coworker
  sidebar (named persistent agents, `1` on Starter, `3–5` on Builder) and
  inline **Approve / Deny** cards when an async worker requests confirmation.
- **Grokbot-style non-blocking coordinator:**
  - The main `LiteAgent` Durable Object acts purely as a fast conversational
    Chief of Staff (`<1 s` responsiveness). It never blocks the chat thread on
    long web searches, multi-step MCP chains, or remote computer commands.
  - When a request requires real work, the coordinator dispatches an async
    **background worker DO / Cloudflare Workflow** (for lightweight cloud tasks)
    or dispatches a durable run to one of the user's **Hivra Agent Computers**
    (via the existing Agent Computer / agent-link contract on Builder/Pro+).
  - The coordinator replies immediately (`"on it — dispatched a worker, keep
    talking"`), stays free for subsequent messages, supports status/cancel, and
    pushes completion summaries or approval cards back into the active Web,
    Telegram, or WhatsApp thread.
- **Agentlas-One / Meta-Muse style multi-bubble replies:**
  - *Note:* Inspected `agentlas-ai/Agentlas-OS`; multi-bubble rendering lives in
    the closed Agentlas Desktop binary, not in `Agentlas-OS`. Hivra implements
    its own clean two-part protocol:
    1. **Mid-turn status bubbles:** A lightweight `send_bubble` tool lets the
       agent send brief updates while async work runs instead of leaving
       silence.
    2. **Structured beat splitting:** Conversational prose may split into `2–4`
       short sequential bubbles using an explicit delimiter. The parser must
       **never** split inside fenced code blocks, tables, or structured lists.
  - **Delivery pacing:** Web UI (`LiteAgentApp.tsx`) reveals sequential bubbles
    with a short typing indicator (`~300–700 ms`, proportional to bubble length,
    skipped for code/tables). Telegram and WhatsApp send each beat as a separate
    message with `typing` chat actions and safe HTML escaping.
- **Shared UniiChat + OptMem memory (`services/memory-worker`):**
  - Replace `LiteAgent`'s isolated 100-note SQLite table with an account-scoped
    key into `services/memory-worker` (`/v1/*` or `/mcp`), exposing `wake`,
    `remember`, `recall`, `zoom`, `summarize`, and `forget`.
  - Result: endless single-thread continuity (UniiChat style) with zero vector
    DB overhead, and **one shared memory** across the user's `$5` Personal Agent
    and their Work Agents / Agent Computers (Pro/Power/Home-Relay).
- **Channels:** Add Telegram (`POST /telegram/webhook/:agentId` with
  `X-Telegram-Bot-Api-Secret-Token` validation) and WhatsApp webhook routes on
  `lite-agent-worker`, reusing the same non-blocking coordinator and
  multi-bubble emitter.
- **Starter `$1` one-time inference allowance & default model:**
  - Verified `$5` Starter / `$25` Builder holders receive a **one-time `$1.00`
    inference allowance** on default model **`DeepSeek 4.1 Flash`** (then BYOK
    or managed-Venice top-up).
  - Anti-sybil safeguards (no time locks, preserving `TOKENOMICS.md`):
    1. **One-claim-ever ledger** keyed uniquely by both Clerk `user_id` AND
       normalized Base `wallet_address` (moving `$5` to a fresh account cannot
       re-claim `$1`).
    2. **`signup_risk_assessments` risk gate** (blocks `block` / `high` /
       `critical` or unsatisfied `require_card` sign-ups).
    3. **Daily burn cap of `$0.25/day`** (UTC rollover) until the `$1.00` total
       is consumed.
- **Cardless wallet unlock (`free-plan-closure.ts`):** Verified `$5` Starter /
  `$25` Builder wallet holders (outside `GB` / blocked geos) bypass the closed
  Free plan with **no 7-day card trial required**. Blocked geos retain the
  7-day card trial.
- **Upgrade bridge:** One-click **"Give this agent a real computer"** CTA
  inside the Personal Agent UI launches a full Hivra Agent Computer (Codex,
  Claude Code, OpenClaw, Agent Zero, Ubuntu/Omarchy desktop) already connected
  to the same `memory-worker` account memory.

### 3.2 Work Agent / Team Hub — real compute, not the `$5` bot

- Multi-agent workspaces, live browsers, coding subscriptions (Claude Code /
  Codex), and team boards belong on **real compute**:
  - **Builder (`$25` hold):** User's own Mac, PC, Raspberry Pi, or Hetzner
    server connected via Hivra's **Home-Machine Relay** (`$0` server cost to
    Hivra).
  - **Pro / Power / Command:** Hivra-hosted isolated Agent Computers (or metered
    credits).
- **Third-party Work runtimes (`nuphos/nuphos`, `rerun-build/rerun`):**
  - Add Nuphos (team chats over Claude Code / Codex subscriptions + approval
    cards) and Rerun (`AGPL-3.0`, AI coworker board + routines + integrations)
    as **launchable third-party catalog runtimes** on user or Hivra computers,
    following the exact same unbundled adapter boundary used for OpenClaw and
    Agent Zero in [`OPEN-SOURCE-BOUNDARY.md`](../../OPEN-SOURCE-BOUNDARY.md).
  - Do **not** copy `rerun` (`AGPL-3.0`) or `nuphos` source code into Hivra's
    `Apache-2.0` dashboard.

---

## 4. 5-rung pricing, token-holder, and capacity ladder (Target)

### Hardware & unit-economics baseline

Hivra Cloud hosts run on Kimsufi / SoYouStart (OVH Eco) **128 GB RAM**
dedicated servers (12 threads):

- **vCPU vs. RAM rule:** Agents spend most wall-clock time waiting on LLM APIs,
  so vCPU safely oversubscribes (~2×), and deep-sleep reclaim
  (`20261125030000_classic_holder_sleep.sql`) reclaims idle RAM. Active
  Chromium, desktops, and Docker still bound live memory, so Command stays
  capped at **`16 vCPU / 32 GB`** (`max 8 vCPU / 16 GB` per VM across 2 boxes)
  rather than `48 GB`.
- **Predictable per-box holder seat release (128 GB boxes):** Every time a
  fresh 128 GB box is added, holder capacity expands by a fixed, predictable
  schedule (oversubscription observed empirically alongside deep-sleep):
  - **Pro (`$299` hold):** `+5` seats / box
  - **Power (`$599` hold):** `+5` seats / box
  - **Command (`$3,000+` hold):** `+2` seats / box (**`6` spots initially**
    across 3 boxes)
- The `$49/mo` intermediate Command plan is skipped to keep the hosted ladder
  clean (`$9.99` → `$19.99` → `$99/mo`); users needing larger single-box
  hardware use **My Cloud (Hetzner)** or **My Server (Home-Machine Relay)**.

### Complete ladder

| Tier | Status | Card (Monthly / Yearly) | Yearly `$HIVRA` Pay | Hold Floor (locked at entry) | Seat Cap (128 GB boxes) | Storage | Compute, Pooled Agents & Perks |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **Starter** | Target | — | — | **`$5`** | **Unlimited** | **`500 MB`** | 1 Cloudflare Personal Agent (`lite-agent-worker`, non-blocking coordinator, multi-bubble Web + Telegram/WhatsApp, `memory-worker` Shared Memory, **one-time `$1` allowance** on **`DeepSeek 4.1 Flash`** at `$0.25/day` cap before BYOK / managed-Venice, cardless unlock outside `GB`); follow-up: `3/day` cron/heartbeat quota + Discord/webhook channels |
| **Builder** | Target | — | — | **`$25`** | **Unlimited** | **`2 GB`** | Up to 5 Personal Agents + **Home-Machine Relay** (connect own PC/Mac/Pi to run Nuphos/Rerun/Codex/OpenClaw) + **Community Fleets** (per-member spend-capped Telegram group bots on holder's own key) + **1-Click Agent Packs**; follow-up: `20/day` cron/heartbeat quota + Discord/custom webhook channels |
| **Pro** (`operator`) | Live on `canary` | `$9.99/mo` / `$79/yr` | `$49/yr` | **`$299`** | **`5` seats / box** | **`40 GB` SSD** | `2 vCPU / 4 GB` pool, up to **`8` pooled agents** (Basic `2.0×` auto oversubscription; Advanced `1.0×–3.0×`, storage never oversubscribed) + Personal Agents linked to Shared Memory |
| **Power** (`fleet`) | Live on `canary` | `$19.99/mo` / `$149/yr` | `$99/yr` | **`$599`** | **`5` seats / box** | **`100 GB` SSD** | `4 vCPU / 8 GB` pool, up to **`16` pooled agents** (Basic `2.0×` auto oversubscription; Advanced `1.0×–3.0×`, storage never oversubscribed) + Personal Agents linked to Shared Memory |
| **Command** (`command`) | Target (replaces internal `$49/mo`) | `$99/mo` / `$950/yr` | **`$749/yr`** | **`$3,000+`** | **`2` seats / box (`6` spots now)** | **`320 GB` SSD** | `16 vCPU / 32 GB` total pool (`max 8 vCPU / 16 GB` per VM across 2 boxes), up to **`40` pooled agents** (Basic `2.0×` auto oversubscription; Advanced `1.0×–3.0×`, storage never oversubscribed) |

### Cross-tier perks for all verified holders (Target)

- **Hivra Lab early access (follow-up):** Opt-in access to private-preview
  runtimes and clients (Omarchy, Windows guest on own Proxmox, macOS/desktop
  alpha builds).
- **Managed-Venice `$HIVRA` top-up bonus (follow-up):** Existing
  `managed-venice-discounts.ts` bonus credits usable directly inside Personal
  Agents as well as full Agent Computers.
- **Compute boost stacking (follow-up):** Existing `venice-compute-boost.ts`
  compute boost remains stackable alongside `$HIVRA` holder entitlements for
  qualifying accounts.
- **Daily cron / heartbeat quotas & extra channels (follow-up):** Scheduled
  Cloudflare cron/heartbeat quotas (`3/day` Starter, `20/day` Builder) plus
  Discord and custom webhook channels alongside Web, Telegram, and WhatsApp.
- **1-Click Agent Packs (Builder+, implemented in PR #1027):** Pre-wired
  Personal Agent personas, capability toggles, and MCP templates (e.g. Daily
  Brief on Telegram, GitHub PR Watcher, Research Scout) — directly shipping the
  **Packs** proposal in [`TOKENOMICS.md`](../../../TOKENOMICS.md).

---

## 5. Compliance, security, and threat model

### Policy invariants

1. **`TOKENOMICS.md` rules:** No staking, no yield, no time-locks, no buying
   extra sandbox/security authority. Qualifying token quantity locks at first
   qualification so market dips never downgrade an active holder. Seat caps on
   Pro, Power, and Command reflect physical server inventory (`waitlisted` /
   `admitted`), not artificial scarcity.
2. **UK / `GB` geo-policy (`TOKEN-GEO-POLICY.md`):** Every new token-gating
   route or entitlement check must be classified in `token-geo-surfaces.test.ts`
   before merge. Blocked geos must not see token promotions and must retain the
   card/trial path without dead-ending.
3. **Open-source boundary (`OPEN-SOURCE-BOUNDARY.md`):** `lite-agent-worker`,
   `memory-worker`, and dashboard UI remain Hivra-authored `Apache-2.0`.
   Third-party runtimes (`nuphos`, `rerun`) stay unbundled external installers
   with pinned upstream provenance.

### Threat table

| Threat | Mitigation | Verification |
| --- | --- | --- |
| **Sybil farming of `$5` starter inference** | Enforce 1 verified wallet → 1 Hivra account; hard daily/starter message cap (`LITE_DAILY_MESSAGES` or capped Venice starter credit); BYOK required past cap; existing `signup_risk_assessments` abuse checks. | Unit + pglite test: duplicate wallet rejected; allowance returns `429 daily_limit` at cap. |
| **Telegram / WhatsApp webhook spoofing** | Require per-agent secret token (`X-Telegram-Bot-Api-Secret-Token` / WhatsApp HMAC signature) verified in constant time before waking `LiteAgent`. | Miniflare Worker test: missing/bad secret returns `401/403` with zero DO writes. |
| **Async coordinator fan-out / runaway cost** | Cap concurrent background workers per account (`2` Starter, `5` Builder), hard wall-clock timeout per worker, explicit user cancel control, and per-run token/step budget. | Miniflare test: exceeding concurrency returns `429`; cancel stops worker and records cancelled state. |
| **Cross-tenant memory leakage** | Each account gets its own `memory-worker` DO keyed by Hivra account id with `MEMORY_SECRET`-signed revocable keys; `LiteAgent` never accepts caller-supplied account ids. | Worker test: account A key cannot `wake`/`recall` account B memories (`403/404`). |
| **Multi-bubble splitter corrupting code/tables** | Delimiter parser skips fenced code blocks and markdown tables, caps bubbles at `4` per turn, and falls back to a single bubble on malformed output. | Unit tests covering code blocks, tables, nested lists, and >4 beats. |
| **Command hardware bleed on SYS boxes** | Hard seat cap (`1–2` per fresh SYS box), `maxCpuPerAgent: 8` / `maxRamPerAgent: 16384`, per-seat idle pause policy, and yearly `$HIVRA` floor (`$749–$799/yr`) above raw COGS. | Pglite seat-admission test: `(cap + 1)`th holder enters `waitlisted`; resize/launch above `8 vCPU / 16 GB` per VM rejected. |

---

## 6. Phased implementation slices and acceptance gates

### Slice 1 — Starter (`$5`) and Builder (`$25`) billing & entitlements
- Extend `holder-tier-terms.ts`, `tier-thresholds.ts`, `live-thresholds.ts`,
  `token-tier-eligibility.ts`, and `free-plan-closure.ts` with `starter` (`$5`,
  unlimited seats) and `builder` (`$25`, unlimited seats).
- Classify every touched route in `token-geo-surfaces.test.ts`.
- **Gate:** Jest + pglite tests for live threshold pricing, grandfather lock on
  price drop, 1-wallet-1-account uniqueness, unlimited seat admission, and `GB`
  geo-block refusal.

### Slice 2 — `lite-agent-worker` ↔ `memory-worker` & entitlement gate
- Wire `dashboard/src/app/api/lite-agents/[...path]/route.ts` to require an
  active `starter` / `builder` / paid / trial entitlement (replacing the
  flag-only preview gate for non-QA users) and pass tier quotas (`maxAgents`,
  daily allowance) to `LiteAccount`.
- Connect `services/lite-agent-worker` to `services/memory-worker` with
  account-scoped signed keys so `wake`, `remember`, `recall`, `zoom`,
  `summarize`, and `forget` replace the flat 100-note table.
- **Gate:** Miniflare tests for `lite-agent-worker` + `memory-worker` round-trip
  and dashboard proxy auth/tier-enforcement tests.

### Slice 3 — Non-blocking coordinator, multi-bubble UX & Telegram/WhatsApp
- Add async background worker DO / Workflow delegation + `send_bubble` tool +
  code-safe beat splitting to `services/lite-agent-worker`.
- Update `dashboard/src/components/lite-agent/LiteAgentApp.tsx` with Grokbot
  coworker sidebar, sequential multi-bubble typing cadence, inline approval
  cards, and **"Give this agent a real computer"** CTA.
- Add Telegram and WhatsApp webhook routes to `services/lite-agent-worker`.
- **Gate:** Miniflare tests for non-blocking chat during active worker run,
  webhook auth, and multi-bubble formatter; live Canary browser + Telegram
  acceptance check.

### Slice 4 — Builder perks (Home-Machine Relay, Fleets, Packs, Nuphos/Rerun)
- Deploy `host-relay-worker` for Canary, add `transport` migration, and wire
  `--outbound` into "At home" enrollment gated at Builder+ (or paid/trial).
- Add Community Fleets (shared-key, per-member capped Telegram group bots) and
  1-Click Agent Packs to `lite-agent-worker` / dashboard.
- Add unbundled third-party catalog adapters for `nuphos/nuphos` and
  `rerun-build/rerun` (`AGPL-3.0`) on user/Hivra computers.
- **Gate:** No-inbound-port relay enrollment test (per outbound connector spec),
  Fleet per-member cap test, and catalog license/provenance gate pass.

### Slice 5 — Command tier (`$99/mo`, `16 vCPU / 32 GB`, `$3,000+` hold)
- Update `plans.ts`, `agent-slots.ts`, `holder-tier-terms.ts`,
  `token-plan-prices.ts`, and reserved-seat admission config for Command
  (`16 vCPU / 32 GB` pool, `max 8 vCPU / 16 GB` per VM, `8–12` agents, `$99/mo`
  / `$950/yr` card, `$749–$799/yr` `$HIVRA`, `$3,000+` hold capped at `1–2`
  seats per fresh SYS box).
- **Gate:** `plan-ladder` + `holder-admissions.pglite.ts` tests proving strict
  seat cap (`3–6` spots), per-VM `8 vCPU / 16 GB` ceiling, and waitlist
  overflow.

---

## 7. Owner decisions (Locked 2026-12-01)

1. **Starter inference allowance:** **One-time `$1.00` credit** on default model
   **`DeepSeek 4.1 Flash`**, guarded by a one-claim-ever wallet + account
   ledger, `signup_risk_assessments` risk gate, and **`$0.25/day`** daily burn
   cap (no time locks), followed by BYOK or managed-Venice top-up.
2. **Closed Free plan bypass (`free-plan-closure.ts`):** Verified `$5` Starter /
   `$25` Builder wallet holders (outside `GB` / blocked geos) unlock Hivra
   directly with **no 7-day card trial**. Blocked geos keep the 7-day card
   trial.
3. **Command pricing & 128 GB per-box seat releases:** Command yearly `$HIVRA`
   is **`$749/yr`** with **`6` initial holder seats** (`$3,000+` hold). Each
   fresh **128 GB** box predictably releases **`5` Pro, `5` Power, and `2`
   Command** holder seats (oversubscription observed empirically with
   deep-sleep reclaim).
4. **Storage, pooled agent caps & Basic vs. Advanced pool oversubscription:**
   Explicit storage allowances are surfaced on pricing (**Starter `500 MB`**,
   **Builder `2 GB`**, **Pro `40 GB` SSD**, **Power `100 GB` SSD**, **Command
   `320 GB` SSD**). Pooled agent caps scale to **Pro `8`**, **Power `16`**, and
   **Command `40`**. **Basic Mode** defaults to automatic **`2.0×`** vCPU/RAM
   pool oversubscription (zero manual tuning); **Advanced Mode** lets users
   inspect per-agent utilization, runtime isolation (`gVisor` sandbox vs. full
   `KVM` VM), and dial their own pool oversubscription between **`1.0×`**
   (dedicated) and **`3.0×`** bounded strictly to their own hardware pool.
   **Storage GB is never oversubscribed.**
5. **Additional holder perks queued for follow-up phases:** Approved recording
   **daily cron/heartbeat quotas** (`3/day` Starter, `20/day` Builder),
   **Discord & custom webhook channels**, and **compute boost stacking**
   (`venice-compute-boost.ts` alongside `$HIVRA` holder entitlements) alongside
   **Hivra Lab early access** and **Managed-Venice Personal Agent top-up
   bonuses** as follow-up phases after PR #1027 merges.

### Implementation status snapshot

- **Implemented on `canary` (PR #1027 + follow-up PRs 1–3):**
  - Starter (`$5`) & Builder (`$25`) billing + `$1` anti-sybil `DeepSeek 4.1 Flash` allowance + cardless unlock outside `GB`.
  - `lite-agent-worker` ↔ `memory-worker` shared memory, non-blocking coordinator, multi-bubble Web/Telegram/WhatsApp/Discord/Custom Webhooks, scheduled daily check-ins (`3/day` Starter, `20/day` Builder, doubled with Venice boost), Community Fleets, 1-Click Agent Packs, and calm Agentlas-One style Personal Agent UI.
  - Command tier (`$99/mo`, `$950/yr`, `$749/yr` token, `$3,000+` hold, `5/5/2` seats per 128 GB box, `6` initial Command spots), explicit plan storage GB (`500 MB / 2 GB / 40 GB / 100 GB / 320 GB`), pooled agent caps (`8 / 16 / 40`), persisted Basic (`2.0×`) / Advanced (`1.0×–3.0×`) pool controls wired into Billing Overview.
  - Unified `resolveHolderPerks()` with Managed Venice credit visibility and Venice boost stacking, Hivra Lab early-access opt-in (`/dashboard/settings/lab`), and Home-Machine Relay Builder+ entitlement gate + Nuphos/Rerun Work descriptors.
- **Ops cutover remaining:** Enable `HIVRA_LITE_REQUIRE_ENTITLEMENT=1` and `HIVRA_HOME_CONNECTOR_REQUIRE_ENTITLEMENT=1` in Canary env once Cloudflare Workers (`lite-agent-worker`, `memory-worker`, `host-relay-worker`) are deployed and Supabase migrations are applied.
