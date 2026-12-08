// Hivra agent resource gate — the single server-side authority for "does this
// CPU/RAM fit the user's plan + pool?". Shared by BOTH the launch path
// (POST /api/hivra/agents) and the resize path (POST /api/hivra/agents/[id]/action),
// so the per-agent cap and the shared compute pool can never drift between the
// two. The deploy form and the Manage resize selector mirror these same limits
// client-side, but this is the gate that actually decides.

import { supabaseAdmin } from "@/lib/supabase";
import { log } from "@/lib/logger";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { getPlan } from "@/lib/subscription";
import {
  HOSTED_COMPUTE_REQUIRES_PLAN_MESSAGE,
  isFreeAccountEntitlement,
  paysForHostedCompute,
} from "@/lib/billing/hosted-compute";
import { BASE_FLOOR, BROWSER_ADD, isPoolExempt } from "@/lib/hivra/agent-catalog";
import { SLOT_FREEING_LIFECYCLE_IN_LIST } from "@/lib/instance-lifecycle";
import { loadLadderEntitlement } from "@/lib/billing/plan-ladder-entitlement";
import { CARD_TRIAL_UPGRADE_HINT, isInCardTrial } from "@/lib/billing/card-trial";

export function isLaunchQuotaExceededError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const message = (err as { message?: unknown }).message;
  return typeof message === "string" && message.includes("launch_quota_exceeded");
}

export function isActiveComputeStatus(status: unknown): boolean {
  return status === "provisioning" || status === "running" || status === "stopped";
}

function formatGb(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

export interface ComputeUsage {
  usedCpu: number;
  usedRamGb: number;
  activeCount: number;
}

// Sums the user's live compute across Hivra agents + legacy hermes_instances.
// `excludeHivraAgentId` drops one agent from the tally so a RESIZE measures the
// pool as "everything except the box being resized" (otherwise the box would be
// double-counted against its own new size).
//
// The agent count comes from the database's own slot count
// (hivra_owner_agent_slot_count), the same function the launch insert, the
// launch-model reservation and attach enforce under the owner's slot lock, so
// this courtesy check, billing usage and the database cannot count differently.
// It includes agents attached to the owner's Hivra Cloud computers, which have
// no hivra_agents row and use none of the pool's CPU or memory.
export async function loadCurrentComputeUsage(
  userId: string,
  opts?: { excludeHivraAgentId?: string; excludeInstanceIds?: string[] },
): Promise<ComputeUsage> {
  if (!supabaseAdmin) return { usedCpu: 0, usedRamGb: 0, activeCount: 0 };

  const [{ data: hivraAgents, error: hivraAgentsError }, { data: legacyInstances, error: legacyError }, slots] =
    await Promise.all([
      supabaseAdmin
        .from("hivra_agents")
        .select("id, cpu, ram, status, type, operation_kind, operation_payload")
        .eq("user_id", userId)
        .eq("deployment_mode", "hivra-managed")
        .neq("status", "deleted"),
      supabaseAdmin
        .from("hermes_instances")
        .select("id, cpu_limit, ram_limit, status")
        .eq("user_id", userId)
        .eq("product_surface", "hermesos")
        .is("deleted_at", null)
        .not("status", "in", '("deleted")')
        // Exclude gone/cold-archived base instances: their VM is destroyed but
        // the row is routinely left at status='stopped', so a status-only filter
        // would count phantom compute against the user's pool and slot count and
        // wrongly deny a launch they're entitled to.
        .not("lifecycle_state", "in", SLOT_FREEING_LIFECYCLE_IN_LIST),
      supabaseAdmin.rpc("hivra_owner_agent_slot_count", { p_owner: userId }),
    ]);
  const slotCount = slots?.data;
  const slotError = slots?.error ?? (Number.isSafeInteger(slotCount) && (slotCount as number) >= 0
    ? null : new Error("slot count unavailable"));

  if (hivraAgentsError || legacyError || slotError) {
    const error = hivraAgentsError ?? legacyError ?? slotError;
    log.error("hivra resource usage query failed", error ?? new Error("usage query failed"), {
      source: "hivra/resource-gate",
      failureType: "hivra_agent_usage_query_failed",
      userId,
      hivraError: hivraAgentsError ? String(hivraAgentsError.message ?? hivraAgentsError) : null,
      legacyError: legacyError ? String(legacyError.message ?? legacyError) : null,
      slotError: slotError ? String((slotError as { message?: unknown }).message ?? slotError) : null,
      verboseErrors: true,
    });
    throw new Error("Could not verify remaining compute");
  }

  const excludeId = opts?.excludeHivraAgentId;
  const hivra = (Array.isArray(hivraAgents) ? hivraAgents : []).filter(
    (row) => isActiveComputeStatus((row as { status?: unknown }).status) && (row as { id?: unknown }).id !== excludeId,
  );
  // A move launch replaces a Hermes instance: its compute and its agent slot
  // are not counted, so the launch may exceed the plan by exactly that instance.
  const excludedInstances = new Set(opts?.excludeInstanceIds ?? []);
  const activeLegacy = (Array.isArray(legacyInstances) ? legacyInstances : []).filter((row) =>
    isActiveComputeStatus((row as { status?: unknown }).status),
  );
  const legacy = activeLegacy.filter((row) => !excludedInstances.has(String((row as { id?: unknown }).id)));
  const excludedSlots = activeLegacy.length - legacy.length;
  // Pool-exempt agents (e.g. Aeon) consume a slot but not the CPU/RAM pool, so
  // their reserved compute is excluded from the budget other agents draw from.
  const reservedResizeNum = (row: Record<string, unknown>, field: "cpu" | "ram"): number => {
    const base = Number(row[field]) || 0;
    if (row.operation_kind !== "resize" || !row.operation_payload || typeof row.operation_payload !== "object") return base;
    const pending = Number((row.operation_payload as Record<string, unknown>)[field]);
    return Number.isFinite(pending) && pending > base ? pending : base;
  };
  const usedHivraCpu = hivra.reduce((sum, row) => sum + (isPoolExempt(String(row.type)) ? 0 : reservedResizeNum(row as Record<string, unknown>, "cpu")), 0);
  const usedHivraRamGb = hivra.reduce((sum, row) => sum + (isPoolExempt(String(row.type)) ? 0 : reservedResizeNum(row as Record<string, unknown>, "ram")), 0);
  const usedLegacyCpu = legacy.reduce((sum, row) => sum + (Number(row.cpu_limit) || 0), 0);
  const usedLegacyRamGb = legacy.reduce((sum, row) => sum + ((Number(row.ram_limit) || 0) / 1024), 0);

  return {
    usedCpu: usedHivraCpu + usedLegacyCpu,
    usedRamGb: usedHivraRamGb + usedLegacyRamGb,
    activeCount: Math.max(0, (slotCount as number) - excludedSlots),
  };
}

/** Active managed hivra_agents compute (CPU + RAM in MB), including in-flight resize payloads. */
export async function loadActiveHivraAgentsComputeMb(
  userId: string,
): Promise<{ cpu: number; ramMb: number; error: unknown }> {
  if (!supabaseAdmin) return { cpu: 0, ramMb: 0, error: null };
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select("id, cpu, ram, status, type, operation_kind, operation_payload")
    .eq("user_id", userId)
    .eq("deployment_mode", "hivra-managed")
    .neq("status", "deleted");
  if (error) return { cpu: 0, ramMb: 0, error };
  const rows = (Array.isArray(data) ? data : []).filter((r) => isActiveComputeStatus((r as { status?: unknown }).status));
  let cpu = 0;
  let ramMb = 0;
  for (const raw of rows) {
    const row = raw as Record<string, unknown>;
    if (isPoolExempt(String(row.type))) continue;
    const baseCpu = Number(row.cpu) || 0;
    const baseRamGb = Number(row.ram) || 0;
    const op = row.operation_kind === "resize" && row.operation_payload && typeof row.operation_payload === "object"
      ? (row.operation_payload as Record<string, unknown>)
      : null;
    const effCpu = op && Number.isFinite(Number(op.cpu)) && Number(op.cpu) > baseCpu ? Number(op.cpu) : baseCpu;
    const effRamGb = op && Number.isFinite(Number(op.ram)) && Number(op.ram) > baseRamGb ? Number(op.ram) : baseRamGb;
    cpu += effCpu;
    ramMb += effRamGb * 1024;
  }
  return { cpu, ramMb, error: null };
}

/** The launch copy for a full plan. The database refusal maps to the same words. */
export function planAgentLimitMessage(planName: string, maxAgents: number): string {
  return `Your ${planName} plan allows ${maxAgents} active agent${maxAgents === 1 ? "" : "s"}.`;
}

/** The attach gate's copy for a full plan (design 5.8). Nothing is bought or upgraded. */
export function attachPlanAgentLimitMessage(planName: string, maxAgents: number, activeCount: number): string {
  return `Your ${planName} plan allows ${maxAgents} active agent${maxAgents === 1 ? "" : "s"} and you already have ${activeCount}. Upgrade for more slots, or remove an agent first.`;
}

/**
 * The plan's agent limit exactly as the gate resolves it, for writers that
 * pass it to the database (insert_hivra_managed_agent, the v3 launch-model
 * reservation, the attach claim). Null when the owner has no plan access.
 */
function resolveNumericQuota(raw: unknown, fallback: number): number {
  if (raw === null || raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export async function resolvePlanAgentSlots(
  userId: string,
): Promise<{ agentLimit: number; planName: string; freeAccount: boolean } | null> {
  const sub = await resolveEffectiveSubscription(userId);
  if (!sub) return null;
  const plan = getPlan(sub.plan);
  const ladder = await loadLadderEntitlement(userId);
  return {
    agentLimit: resolveNumericQuota(sub.instance_limit, plan.maxAgents),
    planName: ladder?.name ?? plan.name,
    // A Free account has slots but never a Hivra-hosted computer; writers that
    // create hosted compute refuse on this (the launch gate does it earlier).
    freeAccount: isFreeAccountEntitlement(sub),
  };
}

export interface ValidateResourcesInput {
  userId: string;
  type: string;
  /** Requested vCPU (already half-step clamped by the caller). */
  cpu: number;
  /** Requested RAM in GB (already integer clamped by the caller). */
  ram: number;
  /** Hard ceilings. Missing values preserve the legacy pinned allocation. */
  maximumCpu?: number;
  maximumRam?: number;
  browser: boolean;
  /**
   * "launch" enforces the agent-slot count (you're adding a box); "resize" skips
   * the slot check (the box already exists) and excludes the box from pool usage.
   * "attach" checks the slot count only: an agent added to a computer the owner
   * already has shares that computer's CPU and memory (design 5.1).
   */
  mode: "launch" | "resize" | "attach";
  /** Hivra agent id to exclude from pool usage (required for "resize"). */
  excludeAgentId?: string;
  /**
   * Hermes instance ids a "launch" replaces: their CPU/memory and agent slot are
   * left out, so the launch may exceed the plan by exactly those instances.
   */
  excludeInstanceIds?: string[];
  /** Server-side 1:1 replacement allowance for moving an existing Hermes instance without net compute growth. */
  replaceAllowance?: { cpu: number; ram: number };
  /** Slot-only agents (Aeon): skip the pool + per-agent-cap checks. */
  poolExempt?: boolean;
  /** Per-agent launch/resize floor (CPU cores / GB). Defaults to BASE_FLOOR + browser surcharge. */
  floor?: { cpu: number; ram: number };
  /** Agent display name for user-facing denial messages (e.g. "Codex", "Aeon"). */
  agentLabel?: string;
}

export type ValidateResourcesResult = { ok: true } | { ok: false; status: number; message: string };

// The authoritative gate. Order mirrors the historical launch gate so launch
// behavior is byte-for-byte identical when mode === "launch": plan access →
// browser-on-free → slot count → floor → pool budget → per-agent cap.
/** The resource gate, with a way out for a card trial that hits the trial's limits. */
export async function validateAgentResources(params: ValidateResourcesInput): Promise<ValidateResourcesResult> {
  const result = await validateAgentResourcesForPlan(params);
  if (!result.ok && "message" in result && typeof result.message === "string" && (await isInCardTrial(params.userId))) {
    return { ...result, message: `${result.message} ${CARD_TRIAL_UPGRADE_HINT}` };
  }
  return result;
}

async function validateAgentResourcesForPlan(params: ValidateResourcesInput): Promise<ValidateResourcesResult> {
  const agentLabel = params.agentLabel || "this agent";
  const sub = await resolveEffectiveSubscription(params.userId);
  if (!sub) {
    return { ok: false, status: 403, message: `Plan access is required before launching ${agentLabel}.` };
  }

  const plan = getPlan(sub.plan);
  // A plan bought on the plan ladder takes its name and one agent's computer
  // size from the ladder's settings; every other plan from the plan table.
  const ladder = await loadLadderEntitlement(params.userId);
  const planName = ladder?.name ?? plan.name;
  const isFreePlan = sub.plan === "free" || sub.source === "free";

  // A Free account never launches a Hivra-hosted computer, and neither does a
  // trial: hosted compute is paid only. This gate only runs for hivra-managed
  // launches (self-managed, bring-your-own computers skip subscription
  // checks), so refusing here keeps the free account free to use and connect
  // your own box without giving it hosted compute. Resize and attach keep
  // working for boxes an account already has.
  if (params.mode === "launch" && !paysForHostedCompute(sub)) {
    log.warn("hivra resource gate: an account without a paid plan cannot launch Hivra-hosted compute", {
      source: "hivra/resource-gate",
      failureType: isFreeAccountEntitlement(sub)
        ? "hivra_agent_free_account_hosted_compute_denied"
        : "hivra_agent_trial_hosted_compute_denied",
      userId: params.userId,
      agentType: params.type,
    });
    return { ok: false, status: 403, message: HOSTED_COMPUTE_REQUIRES_PLAN_MESSAGE };
  }
  const usage = await loadCurrentComputeUsage(
    params.userId,
    params.mode === "resize"
      ? { excludeHivraAgentId: params.excludeAgentId }
      : params.excludeInstanceIds?.length ? { excludeInstanceIds: params.excludeInstanceIds } : undefined,
  );
  const totalCpu = resolveNumericQuota(sub.total_cpu_budget, plan.totalCpu);
  const totalRamGb = resolveNumericQuota(sub.total_ram_budget, plan.totalRam) / 1024;
  const remainingCpu = Math.max(0, totalCpu - usage.usedCpu);
  const remainingRamGb = Math.max(0, totalRamGb - usage.usedRamGb);
  const maxAgents = resolveNumericQuota(sub.instance_limit, plan.maxAgents);
  const maxCpuPerAgent = ladder?.maxCpuPerAgent ?? plan.maxCpuPerAgent;
  const maxRamPerAgentGb = (ladder?.maxRamPerAgentMb ?? plan.maxRamPerAgent) / 1024;
  const maximumCpu = params.maximumCpu ?? params.cpu;
  const maximumRam = params.maximumRam ?? params.ram;
  const floorCpu = params.floor?.cpu ?? (BASE_FLOOR.cpu + (params.browser ? BROWSER_ADD.cpu : 0));
  const floorRam = params.floor?.ram ?? (BASE_FLOOR.ram + (params.browser ? BROWSER_ADD.ram : 0));

  const denialDetail = {
    source: "hivra/resource-gate",
    failureType: "hivra_agent_resource_gate_denied",
    userId: params.userId,
    mode: params.mode,
    agentType: params.type,
    requestedCpu: params.cpu,
    requestedRam: params.ram,
    browser: params.browser,
    plan: sub.plan,
    planSource: sub.source,
    usedCpu: usage.usedCpu,
    usedRamGb: usage.usedRamGb,
    remainingCpu,
    remainingRamGb,
    totalCpu,
    totalRamGb,
    activeCount: usage.activeCount,
    maxAgents,
  };

  if (params.mode === "attach") {
    if (usage.activeCount >= maxAgents) {
      log.warn("hivra resource gate: agent slot limit reached", denialDetail);
      return { ok: false, status: 403, message: attachPlanAgentLimitMessage(planName, maxAgents, usage.activeCount) };
    }
    return { ok: true };
  }

  if (params.browser && isFreePlan) {
    log.warn("hivra resource gate: browser automation is not available on Free", denialDetail);
    return { ok: false, status: 403, message: "Browser automation requires a paid plan." };
  }

  if (params.mode === "launch" && usage.activeCount >= maxAgents) {
    log.warn("hivra resource gate: agent slot limit reached", denialDetail);
    return { ok: false, status: 403, message: planAgentLimitMessage(planName, maxAgents) };
  }

  if (params.cpu < floorCpu || params.ram < floorRam) {
    log.warn("hivra resource gate: request is below required floor", denialDetail);
    return { ok: false, status: 403, message: `${agentLabel} needs at least ${formatGb(floorCpu)} CPU / ${formatGb(floorRam)} GB.` };
  }

  // Exemption is for a fixed small dashboard, not unlimited unmetered compute.
  // Enforce here for every caller, including resize (launch already pins size).
  if (params.poolExempt && (params.cpu !== floorCpu || params.ram !== floorRam)) {
    return { ok: false, status: 403, message: `${agentLabel} uses a fixed managed size of ${formatGb(floorCpu)} CPU / ${formatGb(floorRam)} GB.` };
  }

  // Pool-exempt agents (Aeon) host on near-zero, fixed compute and never draw
  // from the shared pool, so the remaining-pool and per-agent-cap gates don't
  // apply — only plan access, browser-on-free, and the slot limit do.
  if (!params.poolExempt) {
    const withinReplaceAllowance = Boolean(
      params.replaceAllowance
      && params.cpu <= params.replaceAllowance.cpu
      && params.ram <= params.replaceAllowance.ram,
    );
    if (!withinReplaceAllowance && (params.cpu > remainingCpu || params.ram > remainingRamGb)) {
      log.warn("hivra resource gate: request exceeds remaining pool", denialDetail);
      return {
        ok: false,
        status: 403,
        message: `Your ${planName} pool only has ${formatGb(remainingCpu)} CPU / ${formatGb(remainingRamGb)} GB free.`,
      };
    }

    if (maximumCpu < params.cpu || maximumRam < params.ram) {
      return { ok: false, status: 400, message: "A computer's maximum cannot be lower than its guaranteed allocation." };
    }

    if (maximumCpu > maxCpuPerAgent || maximumRam > maxRamPerAgentGb) {
      log.warn("hivra resource gate: request exceeds per-agent cap", denialDetail);
      return { ok: false, status: 403, message: `Your ${planName} plan allows up to ${formatGb(maxCpuPerAgent)} CPU / ${formatGb(maxRamPerAgentGb)} GB per agent.` };
    }
  }

  return { ok: true };
}
