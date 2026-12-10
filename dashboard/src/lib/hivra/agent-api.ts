"use client";

import { resourceInventory } from "@/lib/workspace/resource-inventory";

// Client for the Hivra agents API (server-backed; replaces the localStorage
// store). Agents are real rows in hivra_agents, provisioned through the
// Proxmox allocator.

import type { ProviderRuntimeUpdateStage } from "./provider-runtime-update-contract";
import type { AgentId } from "./agent-catalog";
import type { GitHubDeploySpec } from "./github-deploy";
import type { InboxPrompt } from "@/lib/agent-inbox/types";
import type { ComputerTemplateId } from "./computer-catalog";
import { readHttpsAuthorizationUrl } from "@/lib/safe-http-url";
import { AGENT_SLOTS } from "@/lib/subscription/agent-slots";
import { isHiddenWelcomeTitle } from "@/lib/hivra/agent-welcome";
import type { AgentDeploymentDestination } from "@/lib/hivra/agent-placement";
import type { HivraAgentActivity } from "./agent-authority";
import type { ManageCapabilities } from "./manage-sections";
import type { ComputerHistoryEvent } from "./computer-history";
import type { AgentAppUpdateReport, AgentCliUpdateReport, AgentSoftwareSummary } from "./agent-cli-status";
import { ComputerUsageViewSchema, type ComputerUsageView } from "./computer-usage-contract";
import type { ProviderAgentReadinessStage } from "./provider-readiness-contract";
import type { ProviderAgentPowerStage } from "./provider-power-contract";
import {
  PROVIDER_RESIZE_BILLING_CONFIRMATION,
  ProviderResizeCatalogSchema,
  ProviderResizeOperationViewSchema,
  ProviderResizeQuoteSchema,
  type ProviderResizeCatalog,
  type ProviderResizeOperationView,
  type ProviderResizeQuote,
  type ProviderResizeStage,
} from "./provider-agent-resize-contract";
import { z } from "zod";
import { readJson } from "@/lib/client/read-json";

export type AgentSleepPolicy = "off" | "t1" | "t3" | "full";
export type AgentStatus = "provisioning" | "running" | "stopped" | "error" | "deleted";

export interface HivraAgent {
  id: string;
  type: AgentId;
  /** Operating-system image/profile. Separate from the optional agent runtime. */
  computer_profile?: ComputerTemplateId | "linux-terminal" | null;
  /** Last verified initial-claim update; owner updates may subsequently change it. */
  omarchy_release_receipt?: { requestedRelease: { release: string; releaseCommit: string; isoSha256: string; isoUrl: string; isoFilename: string };
    observed: { packageVersion: string; osVersion: string; kernelRelease: string; observedAt: string } } | null;
  prepared_update_stage?: string;
  name: string;
  status: AgentStatus;
  /** Display-only current activity; never grants authority to retry an operation. */
  activity?: HivraAgentActivity | null;
  /** Provider authority for this box. Surface authentication is negotiated
   * separately from the running gateway's public capability metadata. */
  deployment_mode?: "hivra-managed" | "self-managed";
  computer_substrate?: "proxmox-kvm" | "provider-vm" | "gvisor" | "do-managed-session";
  gvisor_claude_terminal_image?: string | null;
  /** Last observed provider-readiness stage, not a percentage or launch grant. */
  readiness_stage?: ProviderAgentReadinessStage;
  power_stage?: ProviderAgentPowerStage;
  resize_stage?: ProviderResizeStage | "verification_unavailable";
  /** A My cloud runtime update the poll is observing, or its outcome. */
  runtime_update_stage?: ProviderRuntimeUpdateStage;
  cpu: number;
  ram: number;
  cpu_max?: number | null;
  ram_max?: number | null;
  vmid?: number | null;
  chat_url?: string | null;
  error?: string | null;
  created_at?: string;
  /** First successful user message observed for this box (write-once server stamp). */
  first_usage_at?: string | null;
  /** Set when the box first reached "running" — drives the "updating" vs "provisioning" distinction. */
  provisioned_at?: string | null;
  /** Bearer token for the box's introspection endpoints (sessions/files/skills). */
  api_token?: string | null;
  /** The newest approval or question this agent is waiting on (Needs you). */
  inbox_prompt?: InboxPrompt | null;
  /** Onboarding + identity (the bootstrap system). All optional. */
  goal?: string | null;
  context?: string | null;
  personality?: string | null;
  emoji?: string | null;
  /** The concrete first task the user captured at launch. When present, the
   *  agent's first turn performs it and returns the result ("do, don't show"). */
  first_task?: string | null;
  /** Set once the box's SOUL.md/USER.md/first-conversation prompt are seeded. */
  bootstrapped_at?: string | null;
  /** User opted at launch to bill this agent's LLM usage to their managed
   *  Venice wallet — the connect step defaults its wiring toggle from this.
   *  (Aeon's managed-credits opt-in; orthogonal to llm_config below.) */
  managed_venice?: boolean | null;
  /** Key-free alternative-LLM provider summary (null = native vendor auth).
   *  Drives box-side inference routing for codex (and claude-code post-shim). */
  llm_config?: AgentLlmSummary | null;
  /** What Manage offers for this computer, and why not (server-computed,
   *  public fields only). Absent only from an older server. */
  manage?: ManageCapabilities;
  /** The agents list's stored summary of this agent's software (Claude Code /
   *  Codex version against Hivra's tested one). Absent where not covered. */
  agent_software?: AgentSoftwareSummary | null;
  /** Sleep: awake, draining, napping, hibernating, hibernated, waking or
   *  wake_failed. `status` stays `running` while the agent sleeps. Absent from
   *  an older server, which reads as awake. */
  sleep_state?: string | null;
  sleep_stored_at?: string | null;
  /** Bumped on every sleep or wake change (a bigint, so a number or a string). */
  sleep_generation?: number | string | null;
  /** "Sleep when idle": `full` lets it nap, `off` keeps it awake. */
  sleep_policy?: AgentSleepPolicy | null;
  /** "Keep awake": this agent never sleeps. Holder-funded seats report the effective false. */
  always_on?: boolean | null;
  /** Authoritative funding cohort for this one computer, once admission has assigned it. */
  seat_funding?: "paid" | "holder" | null;
  owner_chat_prewake?: true;
}

export interface HivraAgentSnapshot {
  id: string;
  status: "creating" | "ready" | "restoring" | "failed";
  retentionPolicy: "until_agent_delete";
  createdAt: string;
  readyAt: string | null;
  lastRestoredAt: string | null;
  restoreCount: number;
  error: string | null;
}

/** Key-free summary of an agent's alternative-LLM config (server-sanitized). */
interface AgentLlmSummary {
  provider: "venice";
  mode: "byok" | "managed";
  model: string | null;
  keyPrefix: string | null;
  walletType: "hermesos" | "card" | null;
  enabledAt: string;
}

/** Launch / post-launch LLM provider selection. */
export interface AgentLlmInput {
  provider: "venice";
  mode: "byok" | "managed";
  /** BYOK only. */
  apiKey?: string;
  /** BYOK only: a Venice key saved in the owner's Vault, read by the server
   * instead of being sent again. Never combined with apiKey. */
  vaultKeyId?: string;
  model?: string;
  /** Managed only. */
  walletType?: "hermesos" | "card";
}

export interface CreateAgentInput {
  type: AgentId;
  gvisorWorkload?: "claude-terminal";
  computerProfile?: ComputerTemplateId | "linux-terminal";
  name: string;
  cpu: number;
  ram: number;
  maximumCpu?: number;
  maximumRam?: number;
  browser?: boolean;
  /** Onboarding (the bootstrap system) — what the agent is for + how it shows up. */
  goal?: string;
  context?: string;
  personality?: string;
  emoji?: string;
  /** Deploy-card opt-in: bill this agent's LLM usage to the managed Venice
   *  wallet. Only honored server-side for catalog types with managedVenice. */
  managedVenice?: boolean;
  /** Optional alternative LLM provider (Venice byok/managed) — box-side
   *  inference routing for codex (and claude-code post-shim). */
  llm?: AgentLlmInput;
  /** Explicit placement authority. The server rejects an omitted destination;
   * callers must never infer or silently fall back to managed hosting. */
  deployment: AgentDeploymentDestination;
  /** User-confirmed GitHub container deploy spec for type === "github-app". */
  githubDeploySpec?: GitHubDeploySpec;
  /** Stable owner-generated receipt key for native Codex and Ubuntu launches.
   * Reuse this exact UUID after an uncertain response; never mint one per retry. */
  launchRequestId?: string;
  /** A saved template to start from (id or slug). The server checks the owner
   * may use it and applies its identity and skills; fields sent here win. */
  templateId?: string;
  /** When explicitly true, excludes this newly launched agent from auto-joining
   * the owner's Shared Memory network. Omitted otherwise. */
  sharedMemoryOptOut?: boolean;
}

export class HivraLaunchInProgressError extends Error {
  constructor(readonly launchRequestId: string, message?: string) {
    super(message || "The original launch is still in progress. Check that launch instead of starting another computer.");
    this.name = "HivraLaunchInProgressError";
  }
}

export class HivraLaunchRejectedError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null = null) {
    super(message);
    this.name = "HivraLaunchRejectedError";
  }
}

/** A definite pre-receipt rejection that the user can correct without treating
 * the stable request identity as a terminal journal entry. */
export class HivraLaunchCorrectableError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null = null,
    readonly computerId: string | null = null) {
    super(message);
    this.name = "HivraLaunchCorrectableError";
  }
}

export type HivraLaunchReceipt =
  | { state: "accepted"; phase: string; agent: HivraAgent }
  | { state: "reconciling"; phase: string };

/** Read the owner-bound receipt without submitting another launch. A missing
 * row is deliberately distinct from a failed launch: the original POST may
 * still be reaching the server. */
export async function findHivraLaunchReceipt(launchRequestId: string, signal?: AbortSignal): Promise<HivraLaunchReceipt | null> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  const timeout = window.setTimeout(abort, 10_000);
  let r: Response;
  let j: Awaited<ReturnType<typeof readJson>>;
  try {
    r = await fetch(`/api/hivra/agent-launches/${encodeURIComponent(launchRequestId)}`, {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      redirect: "error",
      signal: controller.signal,
    });
    if (r.status === 404) return null;
    j = await readJson(r);
  } finally {
    window.clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
  const data = j?.data as {
    launchRequestId?: unknown;
    phase?: unknown;
    agent?: HivraAgent;
    launch?: { state?: unknown; phase?: unknown };
  } | undefined;
  if (!r.ok || !j || j.success !== true) {
    const launch = j?.launch as { state?: unknown } | undefined;
    if (launch?.state === "failed") {
      throw new HivraLaunchRejectedError(
        typeof j?.error === "string" ? j.error : "The saved launch stopped before a computer was accepted.",
        r.status,
        typeof j?.code === "string" ? j.code : null,
      );
    }
    throw new Error("The saved launch receipt could not be checked.");
  }
  if (data?.launchRequestId !== launchRequestId || typeof data.phase !== "string") {
    throw new Error("The saved launch receipt was invalid.");
  }
  if (data.agent && typeof data.agent.id === "string" && typeof data.agent.name === "string") {
    return { state: "accepted", phase: data.phase, agent: data.agent };
  }
  if (r.status === 202 && data.launch?.state === "reconciling") {
    return { state: "reconciling", phase: data.phase };
  }
  throw new Error("The saved launch receipt was invalid.");
}

export async function createAgent(input: CreateAgentInput): Promise<HivraAgent> {
  const r = await fetch("/api/hivra/agents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) {
    const launch = j?.launch as { state?: unknown } | undefined;
    const requestId = typeof j?.launchRequestId === "string" ? j.launchRequestId : input.launchRequestId;
    const message = (j?.error as string) || `Provision failed (${r.status})`;
    if ((launch?.state === "reconciling" || launch?.state === "in_progress" || j?.code === "launch_unconfirmed") && requestId) {
      throw new HivraLaunchInProgressError(requestId, message);
    }
    if (launch?.state === "failed" || j?.code === "request_conflict") {
      throw new HivraLaunchRejectedError(
        message,
        r.status,
        typeof j?.code === "string" ? j.code : null,
      );
    }
    // Refused before anything was created (no host could take it right now):
    // back to Review with the reason, never "couldn't confirm".
    if ((r.status >= 400 && r.status < 500) || j?.code === "placement_unavailable" || j?.code === "servers_full") {
      throw new HivraLaunchCorrectableError(
        message,
        r.status,
        typeof j?.code === "string" ? j.code : null,
        typeof j?.computerId === "string" ? j.computerId : null,
      );
    }
    throw new Error(message);
  }
  const data = j.data as {
    agent?: HivraAgent;
    launchRequestId?: unknown;
    launch?: { state?: unknown };
  } | undefined;
  if (
    r.status === 202 &&
    (data?.launch?.state === "in_progress" || data?.launch?.state === "reconciling") &&
    typeof data.launchRequestId === "string" &&
    (!input.launchRequestId || data.launchRequestId === input.launchRequestId)
  ) {
    throw new HivraLaunchInProgressError(data.launchRequestId);
  }
  if (input.launchRequestId) {
    if (
      data?.agent
      && data.launchRequestId === input.launchRequestId
      // A launch with a model key answers from its own admission record,
      // which names the request but has no launch-operation state.
      && (data.launch?.state === "accepted" || (input.llm !== undefined && data.launch === undefined))
    ) return data.agent;
    throw new Error(`Provision returned an invalid receipt (${r.status})`);
  }
  if (data?.agent) return data.agent;
  throw new Error(`Provision returned an invalid response (${r.status})`);
}

export async function listAgents(): Promise<HivraAgent[]> {
  return (await listAgentsResult()).agents;
}

// Error-aware variant; joins shared resourceInventory by default to dedupe /api/hivra/agents.
export async function listAgentsResult(options?: { force?: boolean }): Promise<{ agents: HivraAgent[]; error: string | null }> {
  await resourceInventory.load("hivra", options);
  const state = resourceInventory.getSnapshot().hivra;
  if (state.failed || !state.hasBody) return { agents: [], error: state.error || "Couldn't load your agents" };
  return { agents: (state.body as { data?: { agents?: HivraAgent[] } }).data?.agents || [], error: null };
}

export async function stampAgentFirstUsage(id: string): Promise<void> {
  await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/first-usage`, {
    method: "POST",
    cache: "no-store",
  }).catch(() => {});
}

export async function getAgent(id: string): Promise<HivraAgent | null> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}`, { cache: "no-store" });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) return null;
  return (j.data as { agent: HivraAgent }).agent;
}

export async function deleteAgent(id: string, options: {
  signal?: AbortSignal; onProgress?: (message: string) => void;
  /** Remove only Hivra's record of a computer its host reports gone. */
  recordOnly?: boolean;
} = {}): Promise<void> {
  const stages: Record<string, string> = {
    installer_stopping: "Stopping the original installer before removal…",
    operation_finishing: "Waiting for the current computer operation to finish…",
    provider_cleanup: "Removing the computer and verifying its original cloud resources…",
    access_cleanup: "Verifying that computer access has been revoked…",
  };
  const deadline = Date.now() + 10 * 60_000;
  for (let step = 0; step < 80 && Date.now() < deadline; step++) {
    if (options.signal?.aborted) throw new Error("Removal checks stopped. Completed changes are not undone; refresh the original computer before resuming.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener("abort", abort, { once: true });
    const timeout = setTimeout(abort, Math.min(110_000, deadline - Date.now()));
    let r: Response, j: Record<string, unknown> | null;
    try {
      r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}${options.recordOnly ? "?recordOnly=1" : ""}`, { method: "DELETE", signal: controller.signal, redirect: "error" });
      j = await readJson(r);
    } catch {
      // An uncertain delivery stops the loop. No inferred failure, completed
      // deletion or blind destructive retry follows a lost response.
      throw new Error("Couldn't confirm agent deletion. Refresh the agent to check its status before trying again.");
    } finally { clearTimeout(timeout); options.signal?.removeEventListener("abort", abort); }
    if (!r.ok || !j || j.success !== true) {
      const message = typeof j?.error === "string" ? j.error.trim() : "";
      throw new Error(message || `Couldn't delete the agent (${r.status})`);
    }
    const data = j.data as Record<string, unknown> | null;
    if (r.status === 200 && data?.ok === true) return;
    // Only the exact same computer's explicit continuation protocol can
    // advance another step. A generic success or 202 is never completion.
    if (r.status !== 202 || !data || data.ok !== false || data.pending !== true || data.agentId !== id
      || typeof data.stage !== "string" || !Object.hasOwn(stages, data.stage)) {
      throw new Error(`Couldn't delete the agent (${r.status})`);
    }
    options.onProgress?.(stages[data.stage]);
    await new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); options.signal?.removeEventListener("abort", finish); resolve(); };
      const timer = setTimeout(finish, 5_000);
      options.signal?.addEventListener("abort", finish, { once: true });
      if (options.signal?.aborted) finish();
    });
  }
  throw new Error("Removal has not completed within this check window. The original operation is saved; refresh this computer before resuming. Cloud billing may continue.");
}

export interface PlanInfo {
  subscribed: boolean;
  name: string;
  key: string;
  maxAgents: number;
  maxCpuPerAgent: number;
  maxRamPerAgent: number;
  /** The shared compute POOL (total across all this user's agents), in CPU / GB. */
  poolCpu: number;
  poolRam: number;
  /** Account-wide managed usage from billing, including Hermes. RAM is GB here. */
  usage?: { agentCount: number; usedCpu: number; usedRam: number };
  /** Billing reports no plan at all yet: a new account before the Free plan
   * is turned on. Hivra Cloud launches need a plan first. */
  needsActivation?: boolean;
  /** Billing reports no active plan because this paid one holds the account
   * without granting anything: a payment didn't go through, or it has no
   * agent slots. Free can't be turned on over it; it is settled in Billing.
   * The plan itself stays Free's shape, so nothing reads it as paid. Never
   * set together with `needsActivation`. */
  onHold?: PlanOnHold;
}

export type PlanOnHold = {
  key: string;
  name: string;
  reason: "payment_overdue" | "no_slots";
  /** The billing portal can settle it (a live Stripe subscription bills it). */
  billingPortal: boolean;
};

const FREE_PLAN: PlanInfo = { subscribed: false, name: "Free", key: "free", maxAgents: 1, maxCpuPerAgent: 0.5, maxRamPerAgent: 1, poolCpu: 0.5, poolRam: 1 };

/**
 * True only when `plan` is loaded AND resolves to the FREE tier. Mirrors the
 * repo-wide free-check idiom (`!plan?.subscribed || plan.key === 'free'`) used by
 * OnboardingChecklist and the agent-console paywall, but treats a `null`/undefined
 * plan (still loading) as NOT free so an upgrade pitch never flashes before the
 * user's real plan resolves. Used to fail-closed on the "never pitch a paying
 * customer" rule for the free→paid upgrade prompts.
 *
 * Note: `fetchPlan()` itself falls back to FREE_PLAN on a fetch error, so a paid
 * user hitting a transient /api/billing/usage failure could momentarily read as
 * free here — this is the same fail-to-free behaviour the rest of the dashboard
 * already relies on (feature-lock gating included), and the pitch is non-
 * destructive. The primary "never to paid" guarantee for the sleep prompt is
 * structural: paid tiers are exempt from the inactivity sweep, so they never
 * reach the paused_reason='inactivity' state that surfaces it.
 */
export function isFreePlanInfo(plan: PlanInfo | null | undefined): boolean {
  return !!plan && (!plan.subscribed || plan.key === "free");
}

/** Usage billing observed, with RAM converted from MB to GB; undefined when
 * it is missing or malformed. */
function observedUsage(value: unknown): PlanInfo["usage"] {
  if (!value || typeof value !== "object") return undefined;
  const observed = value as { agentCount?: unknown; usedCpu?: unknown; usedRam?: unknown };
  return typeof observed.agentCount === "number" && Number.isInteger(observed.agentCount) && observed.agentCount >= 0 &&
    typeof observed.usedCpu === "number" && Number.isFinite(observed.usedCpu) && observed.usedCpu >= 0 &&
    typeof observed.usedRam === "number" && Number.isFinite(observed.usedRam) && observed.usedRam >= 0
    ? { agentCount: observed.agentCount, usedCpu: observed.usedCpu, usedRam: observed.usedRam / 1024 }
    : undefined;
}

const PLAN_ON_HOLD_REASONS = new Set(["payment_overdue", "no_slots"]);

/** The paid plan billing says holds an account that has no active plan. */
function planOnHold(value: unknown): PlanOnHold | null {
  if (!value || typeof value !== "object") return null;
  const hold = value as { key?: unknown; name?: unknown; reason?: unknown; billingPortal?: unknown };
  if (typeof hold.key !== "string" || !hold.key.trim() || typeof hold.name !== "string" || !hold.name.trim()) return null;
  if (typeof hold.reason !== "string" || !PLAN_ON_HOLD_REASONS.has(hold.reason)) return null;
  return {
    key: hold.key,
    name: hold.name,
    reason: hold.reason as "payment_overdue" | "no_slots",
    billingPortal: hold.billingPortal === true,
  };
}

// Agent slot counts come from the authoritative source (subscription/agent-slots)
// so the Hermes plans, the Hivra catalog, and this gate can never drift (pre-flight V4).
const HIVRA_MAX_AGENTS: Record<string, number> = {
  free: AGENT_SLOTS.free,
  operator: AGENT_SLOTS.operator,
  fleet: AGENT_SLOTS.fleet,
  command: AGENT_SLOTS.command,
};

// Reads the user's REAL subscription (the same /api/billing/usage the rest of the
// dashboard uses) so Hivra gates launches on their actual plan, not a demo control.
// `subscribed` here means PAID (the auto-created free row is subscribed:true at the
// API but must not unlock paid agents). Plan RAM is in MB → converted to GB; CPU/RAM
// are capped to the Hivra box selectors (8 CPU / 16 GB).
//
// Strict variant for the free→paid pitch surfaces: resolves null when the plan
// is UNKNOWN (request failed / bad payload) instead of defaulting to Free, so
// isFreePlanInfo(null) stays false and a paying customer with one failed
// billing round-trip is never shown an upgrade pitch. Feature-lock callers use
// fetchPlan below, which keeps the house fail-to-Free (a billing outage must
// lock paid features, not unlock them).
export async function fetchPlanStrict(): Promise<PlanInfo | null> {
  try {
    const r = await fetch("/api/billing/usage", { cache: "no-store" });
    const j = await readJson(r);
    if (!r.ok || !j || j.success !== true) return null;
    const d = j.data as {
      subscribed?: boolean;
      usage?: unknown;
      managedUsage?: unknown;
      planOnHold?: unknown;
      plan?: { name?: string; key?: string; maxAgents?: number; maxCpuPerAgent?: number; maxRamPerAgent?: number; totalCpu?: number; totalRam?: number } | null;
    };
    if (!d.subscribed) {
      // No plan. What the account already runs on Hivra Cloud is reported
      // separately (it counts against Free once Free is on); left out when
      // billing couldn't read it, so it stays unknown rather than zero.
      const running = observedUsage(d.managedUsage);
      const runningFields = running ? { usage: running } : {};
      const onHold = planOnHold(d.planOnHold);
      // A paid plan holds the account, and is settled in Billing. Everything
      // else stays Free's, so no caller reads the account as paid or plans
      // beyond what it could get without that plan.
      if (onHold) return { ...FREE_PLAN, ...runningFields, onHold };
      // A new account: Free is what turning a plan on would give.
      return { ...FREE_PLAN, ...runningFields, needsActivation: true };
    }
    // Missing or malformed usage is unknown, not an empty pool. Launch callers
    // require this evidence; plan-only callers keep their existing behavior.
    const usage = observedUsage(d.usage);
    const usageFields = usage ? { usage } : {};
    if (!d.plan) return { ...FREE_PLAN, ...usageFields };
    const key = d.plan.key || "paid";
    if (key === "free") return { ...FREE_PLAN, ...usageFields }; // the free row is subscribed:true but is NOT paid
    const ramGb = Math.max(1, Math.round((Number(d.plan.maxRamPerAgent) || 8192) / 1024)); // plan RAM is MB
    // The POOL is the user's total CPU/RAM budget across all agents (totalCpu/totalRam).
    const poolCpu = Number(d.plan.totalCpu) || Math.min(8, Number(d.plan.maxCpuPerAgent) || 4);
    const poolRam = Math.max(1, Math.round((Number(d.plan.totalRam) || (ramGb * 1024)) / 1024));
    const maxAgents = Number(d.plan.maxAgents);
    return {
      subscribed: true,
      name: d.plan.name || "Plan",
      key,
      maxAgents: Number.isFinite(maxAgents)
        ? maxAgents
        : HIVRA_MAX_AGENTS[key] ?? 1,
      maxCpuPerAgent: Math.min(8, Number(d.plan.maxCpuPerAgent) || 4),
      maxRamPerAgent: Math.min(16, ramGb),
      poolCpu,
      poolRam,
      ...usageFields,
    };
  } catch {
    return null;
  }
}

export async function fetchPlan(): Promise<PlanInfo> {
  return (await fetchPlanStrict()) ?? FREE_PLAN;
}

/**
 * A lifecycle action the server refused or could not verify, with its HTTP
 * status and, where the server gives one, a stable code (for example
 * host_not_ready, busy, not_running or unverified from update_runtime).
 */
export class AgentActionError extends Error {
  readonly status: number;
  readonly code: string | null;
  constructor(message: string, status: number, code: string | null = null) {
    super(message);
    this.name = "AgentActionError";
    this.status = status;
    this.code = code;
  }
}

async function agentActionData(id: string, action: string, extra?: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/action`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...(extra || {}) }),
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) {
    throw new AgentActionError((j?.error as string) || "Action failed", r.status, typeof j?.code === "string" ? j.code : null);
  }
  const data = j.data;
  return data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
}
async function agentAction(id: string, action: string, extra?: Record<string, unknown>): Promise<void> {
  await agentActionData(id, action, extra);
}

/**
 * How a power action ended. `switchedOff`: the computer didn't shut down
 * within `waitedSeconds`, so Hivra switched it off (Stop and Restart), or the
 * owner asked for that (Force off and Force restart).
 */
export interface PowerOutcome {
  switchedOff: boolean;
  waitedSeconds: number | null;
}

function powerOutcome(data: Record<string, unknown>): PowerOutcome {
  const waited = Number(data.waitedSeconds);
  return {
    switchedOff: data.forced === true,
    waitedSeconds: Number.isInteger(waited) && waited > 0 ? waited : null,
  };
}

export const stopAgent = async (id: string): Promise<PowerOutcome> => powerOutcome(await agentActionData(id, "stop"));
export const startAgent = (id: string) => agentAction(id, "start");
export const restartAgent = async (id: string): Promise<PowerOutcome> => powerOutcome(await agentActionData(id, "restart"));
/** Switch the computer off at once, like pulling the plug. */
export const forceStopAgent = (id: string) => agentAction(id, "force_stop");
/** Switch the computer off at once, then start it again. */
export const forceRestartAgent = (id: string) => agentAction(id, "force_restart");
/**
 * The in-place connection-service update. For Claude Code and Codex it also
 * reports what it did about moving the CLI to Hivra's tested version, and for
 * the Aeon dashboard, OpenClaw and Agent Zero about moving the app.
 */
export const updateAgentRuntime = async (id: string): Promise<{ status: string; agentCli?: AgentCliUpdateReport; agentApp?: AgentAppUpdateReport }> => {
  const data = await agentActionData(id, "update_runtime");
  return {
    status: typeof data.status === "string" ? data.status : "running",
    ...(data.agentCli && typeof data.agentCli === "object" ? { agentCli: data.agentCli as AgentCliUpdateReport } : {}),
    ...(data.agentApp && typeof data.agentApp === "object" ? { agentApp: data.agentApp as AgentAppUpdateReport } : {}),
  };
};
export const resizeAgent = async (
  id: string,
  cpu: number,
  ram: number,
  maximumCpu: number,
  maximumRam: number,
): Promise<void> => { await agentAction(id, "resize", { cpu, ram, maximumCpu, maximumRam }); };
export const renameAgent = async (id: string, name: string): Promise<void> => { await agentAction(id, "rename", { name }); };
export const snapshotAgent = async (id: string): Promise<void> => { await agentAction(id, "snapshot"); };
export const restoreAgentSnapshot = async (id: string, snapshotId: string): Promise<void> => {
  await agentAction(id, "restore", { snapshotId });
};

/** How a wake request ended: up, still waking (ask again), or not possible. */
export type WakeAgentResult =
  | { state: "awake"; wakeMs: number | null; sleepGeneration?: number }
  | { state: "waking" }
  | { state: "failed"; message: string };

/**
 * Wake a sleeping agent. The server waits up to 45 seconds: 200 means it is up,
 * 202 means still waking. A network failure or any other answer is "failed",
 * never a throw, so the page can show a plain message and a button to try again.
 */
export type ChatWakeSource = "chat" | "chat-typing" | "chat-open";

export async function wakeAgent(id: string, signal?: AbortSignal, source?: ChatWakeSource): Promise<WakeAgentResult> {
  try {
    const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/wake`, {
      method: "POST", cache: "no-store", signal,
      ...(source ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source }) } : {}),
    });
    const j = await readJson(r);
    const data = j?.success === true && j.data && typeof j.data === "object" ? j.data as Record<string, unknown> : null;
    if (r.ok && data) {
      if (r.status === 202 || data.state === "waking") return { state: "waking" };
      const wakeMs = Number(data.wakeMs);
      const rawGen = data.sleepGeneration;
      const sleepGeneration = typeof rawGen === "number" && Number.isSafeInteger(rawGen) && rawGen >= 0 ? rawGen : undefined;
      return {
        state: "awake",
        wakeMs: Number.isFinite(wakeMs) && wakeMs >= 0 ? wakeMs : null,
        ...(sleepGeneration !== undefined ? { sleepGeneration } : {}),
      };
    }
    return { state: "failed", message: typeof j?.error === "string" && j.error ? j.error : "Your agent could not be woken up. Try again in a moment." };
  } catch {
    return { state: "failed", message: "Could not reach Hivra to wake your agent. Check your connection and try again." };
  }
}

/** The manual test sleep. Throws an Error with a plain message when it cannot. */
export async function sleepAgentNow(id: string, tier: "nap" | "hibernate"): Promise<{ outcome: string; reason: string | null }> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/sleep`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tier }),
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) throw new Error(typeof j?.error === "string" && j.error ? j.error : "Could not put your agent to sleep.");
  const data = j.data && typeof j.data === "object" ? j.data as Record<string, unknown> : {};
  return { outcome: typeof data.outcome === "string" ? data.outcome : "unknown", reason: typeof data.reason === "string" ? data.reason : null };
}

/** Save "Sleep when idle" (sleep_policy) and/or "Keep awake" (always_on). */
export async function saveAgentSleepSettings(
  id: string,
  patch: { sleep_policy?: "off" | "full"; always_on?: boolean },
): Promise<{ sleep_policy: AgentSleepPolicy | null; always_on: boolean; seat_funding?: "paid" | "holder" | null }> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/sleep-settings`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(patch),
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) throw new Error(typeof j?.error === "string" && j.error ? j.error : "Could not save this setting.");
  const data = j.data && typeof j.data === "object" ? j.data as Record<string, unknown> : {};
  return {
    sleep_policy: ["off", "t1", "t3", "full"].includes(String(data.sleep_policy)) ? data.sleep_policy as AgentSleepPolicy : null,
    always_on: data.always_on === true,
    ...(Object.hasOwn(data, "seat_funding") && {
      seat_funding: data.seat_funding === "paid" || data.seat_funding === "holder" ? data.seat_funding : null,
    }),
  };
}

export interface TelegramWakeSetting {
  /** The switch applies to this agent. */
  available: boolean;
  enabled: boolean;
  /** A message would wake the agent right now. */
  armed: boolean;
}

function telegramWakeSetting(data: unknown): TelegramWakeSetting {
  const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
  return { available: d.available === true, enabled: d.enabled === true, armed: d.armed === true };
}

/** Whether "Wake on Telegram messages" applies to this agent, and whether it is on. */
export async function getTelegramWakeSetting(id: string): Promise<TelegramWakeSetting> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/telegram-wake`, { cache: "no-store" });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) return { available: false, enabled: false, armed: false };
  return telegramWakeSetting(j.data);
}

export async function saveTelegramWakeSetting(id: string, enabled: boolean): Promise<TelegramWakeSetting> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/telegram-wake`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) throw new Error(typeof j?.error === "string" && j.error ? j.error : "Could not save this setting.");
  return telegramWakeSetting(j.data);
}

const ProviderResizeViewResponseSchema = z.object({
  operation: ProviderResizeOperationViewSchema.nullable(),
  catalog: ProviderResizeCatalogSchema.nullable(),
}).strict().refine((value) => (value.operation === null) !== (value.catalog === null));

export class ProviderResizeApiError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null) {
    super(message);
    this.name = "ProviderResizeApiError";
  }
}

async function providerResizeResponse(response: Response): Promise<Record<string, unknown>> {
  const body = await readJson(response);
  if (!response.ok || !body || body.success !== true) {
    throw new ProviderResizeApiError(
      typeof body?.error === "string" ? body.error : "The Hetzner resize could not be confirmed.",
      response.status,
      typeof body?.code === "string" ? body.code : null,
    );
  }
  const data = body.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ProviderResizeApiError("The saved Hetzner resize response was invalid.", 502, "response_invalid");
  }
  return data as Record<string, unknown>;
}

export async function getProviderResizeState(id: string): Promise<{
  operation: ProviderResizeOperationView | null;
  catalog: ProviderResizeCatalog | null;
}> {
  const response = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/provider-resize`, {
    method: "GET", cache: "no-store", redirect: "error", credentials: "same-origin",
  });
  return ProviderResizeViewResponseSchema.parse(await providerResizeResponse(response));
}

export async function reviewProviderResize(input: {
  agentId: string;
  operationId: string;
  targetServerType: string;
}): Promise<ProviderResizeQuote> {
  const response = await fetch(`/api/hivra/agents/${encodeURIComponent(input.agentId)}/provider-resize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ mode: "quote", operationId: input.operationId, targetServerType: input.targetServerType }),
    cache: "no-store", redirect: "error", credentials: "same-origin",
  });
  const data = await providerResizeResponse(response);
  return ProviderResizeQuoteSchema.parse(data.quote);
}

export async function confirmProviderResize(input: {
  agentId: string;
  operationId: string;
  quoteFingerprint: string;
}): Promise<ProviderResizeOperationView> {
  const response = await fetch(`/api/hivra/agents/${encodeURIComponent(input.agentId)}/provider-resize`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      mode: "apply",
      operationId: input.operationId,
      quoteFingerprint: input.quoteFingerprint,
      billingConfirmation: PROVIDER_RESIZE_BILLING_CONFIRMATION,
    }),
    cache: "no-store", redirect: "error", credentials: "same-origin",
  });
  const data = await providerResizeResponse(response);
  return ProviderResizeOperationViewSchema.parse(data.operation);
}

/** Why a usage read failed, with the HTTP status and any Retry-After. */
export class ComputerUsageError extends Error {
  constructor(message: string, readonly status: number, readonly retryAfterSeconds: number | null, readonly code: string | null = null) {
    super(message);
    this.name = "ComputerUsageError";
  }
}

/**
 * The computer's live usage (Manage › Overview). `cached` returns what Hivra
 * last read without reading the host again.
 */
export async function getComputerUsage(id: string, options: { cached?: boolean; signal?: AbortSignal } = {}): Promise<ComputerUsageView> {
  const query = options.cached ? "?cached=1" : "";
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/usage${query}`, { cache: "no-store", signal: options.signal });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) {
    const retry = Number(r.headers.get("Retry-After"));
    throw new ComputerUsageError(
      r.status === 429 ? "Usage was refreshed a lot just now." : (j?.error as string) || "Hivra couldn't read this computer's usage.",
      r.status,
      Number.isFinite(retry) && retry > 0 ? retry : null,
      typeof j?.code === "string" ? j.code : null,
    );
  }
  const parsed = ComputerUsageViewSchema.safeParse(j.data);
  if (!parsed.success) throw new ComputerUsageError("Hivra couldn't read this computer's usage.", 502, null);
  return parsed.data;
}

/** The computer's last lifecycle events, newest first (Manage › Advanced). */
export async function getAgentEvents(id: string, signal?: AbortSignal): Promise<ComputerHistoryEvent[]> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/events`, { cache: "no-store", signal });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) throw new Error((j?.error as string) || "Could not load this computer's history.");
  const events = (j.data as { events?: unknown } | undefined)?.events;
  return Array.isArray(events)
    ? events.filter((row): row is ComputerHistoryEvent => Boolean(row) && typeof row === "object"
      && typeof (row as ComputerHistoryEvent).label === "string" && typeof (row as ComputerHistoryEvent).createdAt === "string")
    : [];
}

export async function listAgentSnapshots(id: string): Promise<{
  snapshots: HivraAgentSnapshot[];
  supported: boolean;
  maximum: number;
}> {
  const r = await fetch(`/api/hivra/agents/${encodeURIComponent(id)}/snapshots`, {
    cache: "no-store",
  });
  const j = await readJson(r);
  if (!r.ok || !j || j.success !== true) {
    throw new Error((j?.error as string) || "Could not load restore points");
  }
  const data = j.data as {
    snapshots?: HivraAgentSnapshot[];
    supported?: boolean;
    maximum?: number;
  };
  return {
    snapshots: Array.isArray(data.snapshots) ? data.snapshots : [],
    supported: data.supported === true,
    maximum: Number.isInteger(data.maximum) ? Number(data.maximum) : 5,
  };
}

// ---- Box-side Claude login (browser -> box, the user's own native login) ----
function boxBase(boxUrl: string): string {
  return boxUrl.replace(/\/$/, "");
}

/** An Aeon computer's last sync with the user's GitHub fork, as recorded by
 *  the computer (~/.hivra/aeon-connect.json). `pushReady` means dashboard
 *  saves reach the fork; `workflows` maps each Aeon workflow file to its
 *  GitHub state after the computer enabled the ones GitHub disabled itself.
 *  - auth_failed: GitHub rejected the computer's sign-in (401/403).
 *  - unreachable: GitHub could not be reached; retried until `retryAt`.
 *  - fetch_failed: the fork could not be read; also retried.
 *  - credentials_failed: git could not be given the GitHub sign-in.
 *  - push_denied: GitHub refused the push (token permissions).
 *  - push_failed: the push failed for another reason; `detail` carries what
 *    GitHub said (a repository rule, push protection, a protected branch).
 *  - on_other_branch: the owner checked out another branch by hand; nothing
 *    was changed and saves are not pushed until the default branch is back.
 *  - operation_in_progress: a git rebase, merge or other operation the sync
 *    did not start is unfinished in the clone; nothing was changed and saves
 *    are not pushed until it is finished or cancelled.
 *  GitHub connect fails (HTTP 400) for every status other than syncing, ok,
 *  unreachable and fetch_failed. */
export interface AeonConnectStatus {
  status:
    | "syncing"
    | "ok"
    | "auth_failed"
    | "unreachable"
    | "fetch_failed"
    | "credentials_failed"
    | "push_denied"
    | "push_failed"
    | "on_other_branch"
    | "operation_in_progress"
    | "error";
  repo: string;
  branch: string | null;
  pushReady: boolean;
  workflows: Record<string, string>;
  /** Local branches holding edits that could not be applied to the fork. */
  parkedBranches: string[];
  detail?: string;
  /** How many syncs have run in this series (1 for the first). */
  attempt?: number;
  /** When the computer will try again, for the retried statuses. */
  retryAt?: string;
  at: string;
}

function boxFetch(url: string, init: RequestInit = {}, timeoutMs = 20_000): Promise<Response> {
  const signal = init.signal ?? (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(timeoutMs) : undefined);
  return fetch(url, { redirect: "error", ...init, ...(signal ? { signal } : {}) });
}
export async function boxLoginStatus(boxUrl: string, token?: string | null): Promise<{ loggedIn: boolean; email?: string | null; sub?: string | null; connect?: AeonConnectStatus | null; fresh?: boolean | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/login/status`, { cache: "no-store", headers: boxHeaders(token) });
    if (!r.ok) return { loggedIn: false };
    return (await r.json()) as { loggedIn: boolean; email?: string; sub?: string; connect?: AeonConnectStatus | null; fresh?: boolean | null };
  } catch {
    return { loggedIn: false };
  }
}

export interface BoxLoginStart {
  url: string;
  /** Codex device-auth: the one-time code the user enters at the URL. */
  code?: string | null;
  /** True for the codex device-auth flow (no code to paste back). */
  deviceAuth?: boolean;
}

export async function boxLoginStartRaw(boxUrl: string, token?: string | null): Promise<BoxLoginStart> {
  const r = await boxFetch(`${boxBase(boxUrl)}/api/login/start`, { method: "POST", headers: boxHeaders(token), redirect: "error", signal: AbortSignal.timeout(15_000) });
  const j = (await r.json().catch(() => ({}))) as { url?: string; code?: string; deviceAuth?: boolean; error?: string };
  if (!r.ok || !j.url) throw new Error(j.error || "Could not start login");
  // The box's sign-in address is opened and linked by the caller, so only https is returned.
  const url = readHttpsAuthorizationUrl(j.url);
  if (!url) throw new Error("The box did not return a usable sign-in link. Please try again.");
  return { url, code: j.code || null, deviceAuth: Boolean(j.deviceAuth) };
}

/** Managed-Venice wiring handed to the box at Aeon connect: the box sets these
 *  as secrets/variables on the user's fork so skill runs bill the Hivra wallet.
 *  The box only applies it when the fork's gateway script supports the
 *  VENICE_BASE_URL override (post-sync from upstream) — otherwise it reports
 *  `venice: "unsupported"` and the connect still succeeds. */
export interface BoxVeniceWiring {
  key: string;
  baseUrl: string;
  model?: string;
}

export async function boxLoginComplete(
  boxUrl: string,
  code: string,
  token?: string | null,
  venice?: BoxVeniceWiring | null,
): Promise<{ venice: string | null }> {
  const r = await boxFetch(`${boxBase(boxUrl)}/api/login/complete`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...boxHeaders(token) },
    body: JSON.stringify(venice ? { code, venice } : { code }),
    redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string; venice?: string };
  if (!r.ok || !j.ok) throw new Error(j.error || "Login failed");
  return { venice: j.venice ?? null };
}

// ---- Box introspection: chat-history sessions, file browser, skills ----
// These hit the box's token-gated endpoints (open on legacy/demo boxes). The
// per-box token (when present) is passed as a Bearer header.
function boxHeaders(token?: string | null): Record<string, string> { return token ? { Authorization: `Bearer ${token}` } : {}; }

export interface BoxSession { id: string; title: string; updatedAt: number; }
export interface BoxMessage { role: "user" | "assistant"; text: string; tools: string[] }
export interface BoxFileEntry { name: string; type: "dir" | "file"; size: number; mtime: number; }
export interface BoxSkill { id: string; name: string; description: string; }

export async function listBoxSessions(boxUrl: string, token?: string | null): Promise<BoxSession[]> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/sessions`, { cache: "no-store", headers: boxHeaders(token) });
    if (!r.ok) return [];
    const raw = (await r.json().catch(() => null)) as { sessions?: unknown } | null; const sessions = Array.isArray(raw?.sessions) ? (raw.sessions as BoxSession[]) : [];
    // The box titles a conversation with its first message, which for the
    // first-contact welcome is the hidden setup prompt. That conversation is the
    // owner's to read and continue, so it lists as "Welcome", and a computer
    // whose only history is its welcome still counts as one with history.
    return sessions.map((s) => (isHiddenWelcomeTitle(s.title) ? { ...s, title: "Welcome" } : s));
  } catch { return []; }
}
export async function readBoxSession(boxUrl: string, id: string, token?: string | null): Promise<BoxMessage[]> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/sessions/${encodeURIComponent(id)}`, { cache: "no-store", headers: boxHeaders(token) });
    if (!r.ok) return [];
    const raw = (await r.json().catch(() => null)) as { messages?: unknown } | null; return Array.isArray(raw?.messages) ? (raw.messages as BoxMessage[]) : [];
  } catch { return []; }
}
// ---- Detached chat runs ----
// A chat turn runs on the box independently of the browser request that started
// it, so closing the tab or losing the network does not end the agent's work.
// These let the chat stop a run explicitly and find runs that kept going while
// the page was closed or offline. Boxes on an older runtime have no run API.
export interface BoxChatRun {
  runId: string;
  clientRef: string | null;
  state: "running" | "finished";
  title: string;
  code: number | null;
  stopped: "user" | "disconnect" | null;
  interrupted: boolean;
  agentSessionId: string | null;
  createdAt: string;
  finishedAt: string | null;
}
/** Recent runs, newest first; null when the box predates detached runs, is unreachable, or the signal aborts. */
export async function listBoxChatRuns(boxUrl: string, token?: string | null, signal?: AbortSignal): Promise<BoxChatRun[] | null> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/chat/runs`, { cache: "no-store", headers: boxHeaders(token), signal });
    if (!r.ok) return null;
    const runs = ((await r.json()) as { runs?: BoxChatRun[] }).runs;
    return Array.isArray(runs) ? runs : null;
  } catch { return null; }
}
export function boxChatRunEventsUrl(boxUrl: string, runId: string): string {
  return `${boxBase(boxUrl)}/api/chat/runs/${encodeURIComponent(runId)}/events`;
}
/** Ask the box to end a run. Resolves false when the box could not confirm it. */
export async function stopBoxChatRun(boxUrl: string, runId: string, token?: string | null): Promise<boolean> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/chat/runs/${encodeURIComponent(runId)}/stop`, {
      method: "POST", headers: boxHeaders(token), keepalive: true,
    });
    return r.ok;
  } catch { return false; }
}

export async function listBoxFiles(boxUrl: string, dir: string, token?: string | null): Promise<{ path: string; entries: BoxFileEntry[]; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/files?path=${encodeURIComponent(dir)}`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { path?: string; entries?: BoxFileEntry[]; error?: string };
    if (!r.ok) return { path: dir, entries: [], error: j.error || `HTTP ${r.status}` };
    return { path: j.path || dir, entries: j.entries || [], error: null };
  } catch (e) { return { path: dir, entries: [], error: (e as Error).message }; }
}
export async function readBoxFile(boxUrl: string, file: string, token?: string | null): Promise<{ content: string; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/file?path=${encodeURIComponent(file)}`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { content?: string; error?: string };
    if (!r.ok) return { content: "", error: j.error || `HTTP ${r.status}` };
    return { content: j.content || "", error: null };
  } catch (e) { return { content: "", error: (e as Error).message }; }
}
// Save a text file under the box HOME (the Files tab's edit mode). The box
// requires its API token for writes (legacy token-less boxes are read-only) and
// only allows editing existing, non-credential files up to 512KB.
export async function writeBoxFile(boxUrl: string, file: string, content: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/file`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ path: file, content }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
// ---- Moving an existing agent onto this box --------------------------------
// The Manage "Move an agent from your device" flow: mint a single-use transfer
// token for the prompt the owner pastes into their local agent, track the
// restore, or push a bundle the owner already has. Everything goes
// browser-to-box direct — the bundle never passes through Vercel.
export interface BoxImportStatus {
  supported: boolean;
  state: "idle" | "unpacking" | "restoring" | "restarting" | "done" | "error";
  detail?: string;
  restored?: string[];
  skipped?: string[];
  files?: number;
  error?: string | null;
  finishedAt?: number;
}
export async function boxImportToken(boxUrl: string, token?: string | null): Promise<{ token: string; expiresAt: string }> {
  const r = await boxFetch(`${boxBase(boxUrl)}/api/import/token`, { method: "POST", headers: boxHeaders(token) });
  const j = (await r.json().catch(() => ({}))) as { token?: string; expiresAt?: string; error?: string };
  if (!r.ok || !j.token || !j.expiresAt) throw new Error(j.error || `HTTP ${r.status}`);
  return { token: j.token, expiresAt: j.expiresAt };
}
export async function boxImportStatus(boxUrl: string, token?: string | null): Promise<BoxImportStatus | null> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/import/status`, { cache: "no-store", headers: boxHeaders(token) });
    if (!r.ok) return null;
    return (await r.json()) as BoxImportStatus;
  } catch { return null; }
}
export async function boxImportPush(boxUrl: string, data: Blob, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/import`, {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream", ...boxHeaders(token) },
      body: data,
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function listBoxSkills(boxUrl: string, token?: string | null): Promise<BoxSkill[]> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/skills`, { cache: "no-store", headers: boxHeaders(token) });
    if (!r.ok) return [];
    return (((await r.json()) as { skills?: BoxSkill[] }).skills) || [];
  } catch { return []; }
}
export async function deleteBoxSkill(boxUrl: string, id: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/skills/${encodeURIComponent(id)}`, { method: "DELETE", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- Telegram: connect the box's bux Telegram bot to a user's bot token ----
// The box's bux-tg service ships upstream `browser-use/bux`, which supports two
// auth shapes:
//   1. Setup-token deeplink (modern): /etc/bux/tg.env carries TG_SETUP_TOKEN and
//      the first chat to redeem `t.me/<bot>?start=<token>` binds + burns the
//      token (single-use, constant-time compare on the box). The dashboard
//      requests this mode by calling /api/telegram/connect without an ownerId.
//   2. Pre-set owner id (legacy / advanced fallback): /etc/bux/tg.env carries
//      TG_OWNER_ID and the bot auto-binds the owner's first private DM. The
//      dashboard requests this by passing the ownerId.
// Bound the Telegram box round-trips. Without a deadline a blackholed/slow box
// leaves the connect flow's spinner (or the status poll) hanging indefinitely —
// the same silent-hang class fixed on the Hermes lane. AbortSignal.timeout fails
// the fetch with a TimeoutError; connect maps it to a friendly retryable error,
// status/disconnect fall back to their "not connected" defaults.
const TELEGRAM_STATUS_TIMEOUT_MS = 8000;
const TELEGRAM_CONNECT_TIMEOUT_MS = 25000;
const TELEGRAM_SAVE_TIMEOUT_MESSAGE =
  "Saving is taking longer than expected — your bot may still be restarting. Try again in a moment.";

function isTelegramAbortError(e: unknown): boolean {
  return e instanceof DOMException && (e.name === "TimeoutError" || e.name === "AbortError");
}

export interface TelegramStatus {
  connected: boolean;
  active: boolean;
  ownerId: string | null;
  /** When set, the box wrote a setup-token to tg.env on connect; the dashboard
   *  surfaces this via the deeplink. The box keeps it ONLY until the first
   *  bind (then `burn_setup_token` wipes it), so subsequent status reads will
   *  return null even on a healthy connected bot. */
  setupToken?: string | null;
  /** The bot's @username (when the server has it), for building deeplinks and
   *  for the "Open in Telegram" button. */
  botUsername?: string | null;
}
export async function telegramStatus(boxUrl: string, token?: string | null): Promise<TelegramStatus> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/telegram/status`, {
      cache: "no-store",
      headers: boxHeaders(token),
      signal: AbortSignal.timeout(TELEGRAM_STATUS_TIMEOUT_MS),
    });
    if (!r.ok) return { connected: false, active: false, ownerId: null };
    return (await r.json()) as TelegramStatus;
  } catch { return { connected: false, active: false, ownerId: null }; }
}
export interface TelegramConnectResult {
  ok: boolean;
  botUsername?: string | null;
  /** Present when the box provisioned the bot in deeplink-pairing mode. */
  setupToken?: string | null;
  error: string | null;
}
/** Connect the bot. Omit `ownerId` for the modern setup-token deeplink flow;
 *  pass it to bypass pairing and pre-bind the user (advanced fallback). */
export async function telegramConnect(
  boxUrl: string,
  botToken: string,
  ownerId: string | null,
  token?: string | null,
): Promise<TelegramConnectResult> {
  try {
    const payload: Record<string, unknown> = { botToken };
    if (ownerId) payload.ownerId = ownerId;
    const r = await boxFetch(`${boxBase(boxUrl)}/api/telegram/connect`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...boxHeaders(token) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TELEGRAM_CONNECT_TIMEOUT_MS),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; botUsername?: string; setupToken?: string; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, botUsername: j.botUsername ?? null, setupToken: j.setupToken ?? null, error: null };
  } catch (e) { return { ok: false, error: isTelegramAbortError(e) ? TELEGRAM_SAVE_TIMEOUT_MESSAGE : (e as Error).message }; }
}
/** Disconnect the bot. Throws when the box refuses or the request fails, so the
 *  caller keeps the connected state (the bot is still live on the box). */
export async function telegramDisconnect(boxUrl: string, token?: string | null): Promise<void> {
  const r = await boxFetch(`${boxBase(boxUrl)}/api/telegram/disconnect`, {
    method: "POST",
    headers: boxHeaders(token),
    signal: AbortSignal.timeout(TELEGRAM_CONNECT_TIMEOUT_MS),
  });
  if (!r.ok) {
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    throw new Error(j.error || `HTTP ${r.status}`);
  }
}

// ---- browser automation toggle (Chrome + live-view stack on/off) ----
// `enabled` reflects the box's real runtime state (is the keeper service active).
export async function browserStatus(boxUrl: string, token?: string | null): Promise<{ enabled: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/browser/status`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { enabled?: boolean; error?: string };
    if (!r.ok) return { enabled: false, error: j.error || `HTTP ${r.status}` };
    return { enabled: Boolean(j.enabled), error: null };
  } catch (e) { return { enabled: false, error: (e as Error).message }; }
}
export async function browserToggle(boxUrl: string, enabled: boolean, token?: string | null): Promise<{ ok: boolean; enabled?: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/browser/toggle`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ enabled }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; enabled?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, enabled: j.enabled, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- Claude app on Ubuntu Desktop computers (optional, owner-initiated) -----
// The computer's gateway asks a narrow root helper to report, add, update, switch
// the view of, or remove Anthropic's own Claude app inside the contained desktop.
// The owner signs in to the app themselves; nothing here handles that sign-in.
export type ClaudeAppView = "app" | "desktop";
export type ClaudeAppStatus = {
  enabled: boolean;
  desktopRunning: boolean;
  installedVersion: string | null;
  pinnedVersion: string | null;
  updateAvailable: boolean;
  appRunning: boolean;
  mode: ClaudeAppView;
  profileSaved: boolean;
  installing: boolean;
  lastError: string | null;
  /** The owner's clipboard switch for the desktop, off unless they turned it on.
   * null: this computer's software predates the switch (an update brings it). */
  clipboard: boolean | null;
};
const CLAUDE_APP_PROTOCOL = "hivra-claude-app-v1";
function parseClaudeAppStatus(value: unknown): ClaudeAppStatus | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || v.protocol !== CLAUDE_APP_PROTOCOL) return null;
  const version = (x: unknown) => typeof x === "string" && /^[0-9.]{1,32}$/.test(x) ? x : null;
  return {
    enabled: v.enabled === true,
    desktopRunning: v.desktopRunning === true,
    installedVersion: version(v.installedVersion),
    pinnedVersion: version(v.pinnedVersion),
    updateAvailable: v.updateAvailable === true,
    appRunning: v.appRunning === true,
    mode: v.mode === "desktop" ? "desktop" : "app",
    profileSaved: v.profileSaved === true,
    installing: v.installing === true,
    lastError: typeof v.lastError === "string" && v.lastError ? v.lastError.slice(0, 200) : null,
    clipboard: typeof v.clipboard === "boolean" ? v.clipboard : null,
  };
}
/** `available: false` means this computer does not offer the Claude app at all
 * (an older gateway, another computer kind); the screen then shows nothing. */
export async function claudeAppStatus(boxUrl: string, token?: string | null): Promise<{ available: boolean; status: ClaudeAppStatus | null; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/status`, { cache: "no-store", headers: boxHeaders(token) });
    if (r.status === 404) return { available: false, status: null, error: null };
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return { available: true, status: null, error: (j as { error?: string }).error || `HTTP ${r.status}` };
    const status = parseClaudeAppStatus(j);
    return status ? { available: true, status, error: null } : { available: true, status: null, error: "The Claude app status was not understood." };
  } catch (e) { return { available: true, status: null, error: (e as Error).message }; }
}
export async function claudeAppInstall(boxUrl: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/install`, { method: "POST", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function claudeAppSetView(boxUrl: string, mode: ClaudeAppView, token?: string | null): Promise<{ ok: boolean; applied?: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/mode`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ mode }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; applied?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, applied: j.applied === true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function claudeAppRemove(boxUrl: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/remove`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ confirm: true }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// The desktop clipboard: an owner switch, then one request per Paste in / Copy out.
// Selkies' own clipboard stays off; nothing moves unless the owner presses a button.
export async function desktopClipboardSet(boxUrl: string, enabled: boolean, token?: string | null): Promise<{ ok: boolean; clipboard?: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/clipboard`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ enabled }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; clipboard?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, clipboard: j.clipboard === true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function desktopClipboardPaste(boxUrl: string, text: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/clipboard/paste`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ text }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function desktopClipboardCopy(boxUrl: string, token?: string | null): Promise<{ ok: boolean; text?: string; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/claude-app/clipboard/copy`, { method: "POST", cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; text?: unknown; error?: string };
    if (!r.ok || !j.ok || typeof j.text !== "string") return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, text: j.text, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- per-box model override (Manage → Model) --------------------------------
// model=null means "the CLI's own default". Changes apply on the NEXT chat turn
// (the box reads ~/.hivra/agent-model per spawn) — no restart, no redeploy.
export async function getBoxModel(boxUrl: string, token?: string | null): Promise<{ model: string | null; error: string | null; hermesConfig: boolean; provider: "venice" | "other" | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/model`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { model?: string | null; error?: string; hermesConfig?: boolean; provider?: string | null };
    if (!r.ok) return { model: null, error: j.error || `HTTP ${r.status}`, hermesConfig: false, provider: null };
    return { model: j.model || null, error: null, hermesConfig: j.hermesConfig === true, provider: j.provider === "venice" || j.provider === "other" ? j.provider : null };
  } catch (e) { return { model: null, error: (e as Error).message, hermesConfig: false, provider: null }; }
}
export async function setBoxModel(boxUrl: string, model: string | null, token?: string | null): Promise<{ ok: boolean; model?: string | null; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/model`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ model: model || "" }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; model?: string | null; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, model: j.model ?? null, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- Hermes restore points (Manage → Restore points) ---------------------------
// Hermes's own checkpoints.enabled. An older connection service answers 404, so
// `supported` is false and Manage asks for the update instead.
export async function getBoxRestorePoints(boxUrl: string, token?: string | null): Promise<{ enabled: boolean; supported: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/restore-points`, { cache: "no-store", headers: boxHeaders(token), redirect: "error", signal: AbortSignal.timeout(15_000) });
    const j = (await r.json().catch(() => ({}))) as { enabled?: boolean; hermesConfig?: boolean; error?: string };
    if (r.status === 404) return { enabled: false, supported: false, error: null };
    if (!r.ok) return { enabled: false, supported: false, error: j.error || `HTTP ${r.status}` };
    return { enabled: j.enabled === true, supported: j.hermesConfig === true, error: null };
  } catch (e) { return { enabled: false, supported: false, error: (e as Error).message }; }
}
export async function setBoxRestorePoints(boxUrl: string, enabled: boolean, token?: string | null): Promise<{ ok: boolean; enabled?: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/restore-points`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ enabled }), redirect: "error", signal: AbortSignal.timeout(15_000) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; enabled?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, enabled: j.enabled === true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// Manage model-key settings use the server-only delivery flow exposed through
// agent-model-settings-api.ts; no browser-to-guest credential writes.

// ---- what the chat gateway offers (GET /api/meta) ------------------------------
export interface BoxChatMeta {
  agentKind: string | null;
  model: string | null;
  /** The effort levels this computer's agent takes with a chat turn. Empty: none, so the chat offers no effort. */
  chatEffort: string[];
}
/** Null: the computer did not answer (an older gateway, or unreachable). The bearer goes only to the
 * computer the chat already sends its turns to; it widens nothing the public answer says about effort. */
export async function getBoxChatMeta(boxUrl: string, token?: string | null, signal?: AbortSignal): Promise<BoxChatMeta | null> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/meta`, { cache: "no-store", headers: boxHeaders(token), signal });
    if (!r.ok) return null;
    const j = (await r.json().catch(() => null)) as { agentKind?: unknown; model?: unknown; chatEffort?: unknown } | null;
    if (!j || typeof j !== "object") return null;
    return {
      agentKind: typeof j.agentKind === "string" ? j.agentKind : null,
      model: typeof j.model === "string" && j.model ? j.model : null,
      chatEffort: Array.isArray(j.chatEffort) ? j.chatEffort.filter((level): level is string => typeof level === "string") : [],
    };
  } catch { return null; }
}

// ---- permission presets (Manage → Permissions) -------------------------------
// null/"" = full access (the box default). "limited" = no shell (claude) /
// workspace sandbox (codex). "readonly" = deny mutating tools / read-only sandbox.
export type BoxRestrict = "" | "limited" | "readonly";
export async function getBoxRestrict(boxUrl: string, token?: string | null): Promise<{ restrict: BoxRestrict; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/restrict`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { restrict?: string | null; error?: string };
    if (!r.ok) return { restrict: "", error: j.error || `HTTP ${r.status}` };
    const v = j.restrict === "limited" || j.restrict === "readonly" ? j.restrict : "";
    return { restrict: v, error: null };
  } catch (e) { return { restrict: "", error: (e as Error).message }; }
}
export async function setBoxRestrict(boxUrl: string, restrict: BoxRestrict, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/restrict`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ restrict }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- git explorer (Git tab) ---------------------------------------------------
export interface GitEntry { x: string; y: string; path: string }
export interface GitStatus { repo: boolean; root?: string; branch?: string | null; branches?: string[]; entries?: GitEntry[]; lastCommit?: string | null; error: string | null }
export async function gitStatus(boxUrl: string, dir: string, token?: string | null): Promise<GitStatus> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/git/status?dir=${encodeURIComponent(dir)}`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as Omit<GitStatus, "error"> & { error?: string };
    if (!r.ok) return { repo: false, error: j.error || `HTTP ${r.status}` };
    return { ...j, repo: Boolean(j.repo), error: null };
  } catch (e) { return { repo: false, error: (e as Error).message }; }
}
export async function gitDiff(boxUrl: string, dir: string, file: string, token?: string | null): Promise<{ diff: string; untracked: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/git/diff?dir=${encodeURIComponent(dir)}&path=${encodeURIComponent(file)}`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { diff?: string; untracked?: boolean; error?: string };
    if (!r.ok) return { diff: "", untracked: false, error: j.error || `HTTP ${r.status}` };
    return { diff: j.diff || "", untracked: Boolean(j.untracked), error: null };
  } catch (e) { return { diff: "", untracked: false, error: (e as Error).message }; }
}
export async function gitCommit(boxUrl: string, dir: string, message: string, paths: string[], token?: string | null): Promise<{ ok: boolean; commit?: string; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/git/commit`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ dir, message, paths }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; commit?: string; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, commit: j.commit, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function gitCheckout(boxUrl: string, dir: string, branch: string, create: boolean, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/git/checkout`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ dir, branch, create }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- uploads (chat attachments) ----------------------------------------------
export async function uploadBoxFile(boxUrl: string, name: string, dataBase64: string, token?: string | null): Promise<{ ok: boolean; path?: string; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/upload`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ name, dataBase64 }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; path?: string; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, path: j.path, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}

// ---- MCP server management (Manage → MCP) --------------------------------------
export interface McpServer { name: string; command: string; args: string[] }
export async function listBoxMcp(boxUrl: string, token?: string | null): Promise<{ servers: McpServer[]; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/mcp`, { cache: "no-store", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { servers?: McpServer[]; error?: string };
    if (!r.ok) return { servers: [], error: j.error || `HTTP ${r.status}` };
    return { servers: j.servers || [], error: null };
  } catch (e) { return { servers: [], error: (e as Error).message }; }
}
export async function addBoxMcp(boxUrl: string, name: string, command: string, args: string[], token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/mcp`, { method: "POST", headers: { "Content-Type": "application/json", ...boxHeaders(token) }, body: JSON.stringify({ name, command, args }) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
export async function removeBoxMcp(boxUrl: string, name: string, token?: string | null): Promise<{ ok: boolean; error: string | null }> {
  try {
    const r = await boxFetch(`${boxBase(boxUrl)}/api/mcp/${encodeURIComponent(name)}`, { method: "DELETE", headers: boxHeaders(token) });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; error?: string };
    if (!r.ok || !j.ok) return { ok: false, error: j.error || `HTTP ${r.status}` };
    return { ok: true, error: null };
  } catch (e) { return { ok: false, error: (e as Error).message }; }
}
