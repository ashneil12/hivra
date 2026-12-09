import { randomUUID } from "crypto";
import { loadActiveHivraAgentsComputeMb } from "@/lib/hivra/resource-gate";
import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { apiError, apiSuccess } from "@/lib/api-response";
import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { readInstanceLiveMutationBlock } from "@/lib/services/instance-live-mutation";
import { applyTierChange } from "@/lib/services/tier-change-service";
import { resolveEffectiveTierSpec, type TierKey } from "@/lib/services/tier-specs";
import {
  getProxmoxHostRoutingConfigFromInfrastructure,
  getProxmoxInfrastructure,
  PROXMOX_RESIZE_VM_CONFIG_APPLIED_MARKER,
  isProxmoxResizeOutcomeIndeterminateConservative,
  resizeProxmoxVm,
} from "@/lib/services/proxmox-instance-service";
import { priorityToCpuUnits } from "@/lib/proxmox/cpu-priority";
import { priorityForResourceTier } from "@/lib/subscription/agent-slots";
import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import { isVeniceBoostEligible } from "@/lib/billing/venice-compute-boost";
import { getPlan } from "@/lib/subscription/plans";
import { proxmoxPlacementRpcPolicy } from "@/lib/proxmox/placement-policy";

/**
 * PATCH /api/instances/[id]/resize
 *
 * Re-applies the user's current resource tier specs to a single VM. Mostly
 * a manual escape hatch — the Stripe webhook (handleSubscriptionChange)
 * applies tier changes to all of a user's instances automatically. This
 * route exists for:
 *   - admin-driven resize after a manual `resource_tier` DB edit
 *   - re-applying caps to a VM that was provisioned before its current
 *     tier (e.g. the user upgraded but the VM still has old caps)
 *   - debugging / poking after warden cache invalidation
 *
 * Body: empty (the VM's `resource_tier` from the DB drives the resize).
 *       To change tier, hit Stripe (live) or `applyTierChange()` directly.
 *
 * For Proxmox VMs only. Hetzner VMs return 501 — those need a container
 * recreate (handled separately by re-provisioning).
 */
export async function PATCH(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (!supabaseAdmin) return apiError("Database not configured", 500);

  const { data: instance, error } = await supabaseAdmin
    .from("hermes_instances")
    .select("id, user_id, resource_tier, seat_funding, product_surface, cpu_limit, ram_limit, config, hetzner_server_id, host_id, status, lifecycle_state, resize_operation_id, resize_target_cpu, resize_target_ram_mb, resize_host_config_applied_at")
    .eq("id", id)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .single();

  if (error || !instance) return apiError("Instance not found", 404);

  const infrastructure = getProxmoxInfrastructure(instance.config);
  if (!infrastructure) {
    return apiError(
      "Live resize is only supported for Proxmox-backed instances. Hetzner instances will pick up new resource caps on next container recreate.",
      501
    );
  }

  const tierKey = (instance.resource_tier || "credit_base") as TierKey;
  // Resolve caps identically to the owner-driven POST path (applyTierChange):
  // include the Venice compute boost for boost-eligible paid users, otherwise
  // an "admin" PATCH silently re-applies smaller UN-boosted caps. Best-effort:
  // a boost-table read hiccup degrades to "no boost" rather than failing the
  // resize.
  const holder = instance.seat_funding === "holder";
  if (holder && (instance.status !== "running" || instance.lifecycle_state !== "active")) {
    return apiError("Start this holder-funded instance before repairing its live caps.", 409);
  }
  let veniceBoost = false;
  try {
    veniceBoost = !holder && await isVeniceBoostEligible(instance.user_id);
  } catch {
    veniceBoost = false;
  }
  const spec = holder
    ? { cpuLimit: instance.cpu_limit, ramLimitMb: instance.ram_limit }
    : resolveEffectiveTierSpec(tierKey, veniceBoost);
  if (holder) {
    // This repair re-applies exactly the allocation already charged to the
    // row. Only a validated DB allocation change may grant a larger size.
    const { data: valid, error: validationError } = await supabaseAdmin.rpc("holder_seat_funding_valid", {
      p_user_id: userId, p_cpu: spec.cpuLimit, p_ram_mb: spec.ramLimitMb,
      p_exclude_hermes_instance_id: id,
    });
    if (validationError) return apiError("Could not verify the token-holder reservation.", 503);
    if (valid !== true) return apiError("This allocation exceeds the available token-holder reservation.", 409);
  } else {
    const currentCpu = Number(instance.cpu_limit ?? 0);
    const currentRam = Number(instance.ram_limit ?? 0);
    const cpuIncreasing = spec.cpuLimit > currentCpu;
    const ramIncreasing = spec.ramLimitMb > currentRam;
    if (cpuIncreasing || ramIncreasing) {
      const sub = await resolveEffectiveSubscription(userId);
      if (!sub) {
        return apiError("An active subscription is required to increase compute resources.", 403);
      }
      const plan = getPlan(sub.plan);
      const maxCpuAllowed = veniceBoost ? Math.max(plan.maxCpuPerAgent, spec.cpuLimit) : plan.maxCpuPerAgent;
      const maxRamAllowed = veniceBoost ? Math.max(plan.maxRamPerAgent, spec.ramLimitMb) : plan.maxRamPerAgent;
      if (cpuIncreasing && spec.cpuLimit > maxCpuAllowed) {
        return apiError(`CPU request exceeds your ${plan.name} plan's per-agent cap of ${plan.maxCpuPerAgent} vCPU.`, 403);
      }
      if (ramIncreasing && spec.ramLimitMb > maxRamAllowed) {
        return apiError(`RAM request exceeds your ${plan.name} plan's per-agent cap.`, 403);
      }
      const productSurface = (instance as { product_surface?: string | null }).product_surface ?? "hermesos";
      const { data: surfaceSiblings, error: siblingErr } = await supabaseAdmin
        .from("hermes_instances")
        .select("id, cpu_limit, ram_limit")
        .eq("user_id", userId)
        .eq("product_surface", productSurface)
        .neq("status", "deleted");
      if (siblingErr) return apiError("Could not verify plan compute budget.", 503);
      const hivraCompute = productSurface === "hermesos" ? await loadActiveHivraAgentsComputeMb(userId) : { cpu: 0, ramMb: 0, error: null };
      if (hivraCompute.error) return apiError("Could not verify plan compute budget.", 503);
      const otherCpu = (surfaceSiblings ?? []).filter((s) => s.id !== id).reduce((acc, r) => acc + Number(r.cpu_limit ?? 0), 0) + hivraCompute.cpu;
      const otherRam = (surfaceSiblings ?? []).filter((s) => s.id !== id).reduce((acc, r) => acc + Number(r.ram_limit ?? 0), 0) + hivraCompute.ramMb;
      const effectiveCpuBudget = veniceBoost ? Math.max(sub.total_cpu_budget, spec.cpuLimit) : sub.total_cpu_budget;
      const effectiveRamBudget = veniceBoost ? Math.max(sub.total_ram_budget, spec.ramLimitMb) : sub.total_ram_budget;
      if (cpuIncreasing && otherCpu + spec.cpuLimit > effectiveCpuBudget) {
        return apiError(`Insufficient CPU budget for your ${plan.name} plan (${sub.total_cpu_budget} vCPU total).`, 403);
      }
      if (ramIncreasing && otherRam + spec.ramLimitMb > effectiveRamBudget) {
        return apiError(`Insufficient RAM budget for your ${plan.name} plan.`, 403);
      }
    }
  }



  const storedResizeOperationId = typeof instance.resize_operation_id === "string" ? instance.resize_operation_id : null;
  const storedTargetMatches = storedResizeOperationId !== null
    && instance.resize_target_cpu != null
    && instance.resize_target_ram_mb != null
    && Number(instance.resize_target_cpu) === Number(spec.cpuLimit)
    && Number(instance.resize_target_ram_mb) === Number(spec.ramLimitMb);
  if (storedResizeOperationId && !storedTargetMatches) {
    return apiError("Another resize operation is already in progress for this instance.", 409);
  }
  const resizeOperationId = storedResizeOperationId ?? randomUUID();
  const resizeOperationPersisted = !holder || storedResizeOperationId !== null;

  const blocked = await readInstanceLiveMutationBlock(supabaseAdmin, id, instance);
  if (blocked) return apiError(blocked, 409);

  let hostConfigAlreadyApplied = false;
  if (!holder) {
    const { data: allocationUpdated, error: allocationError } = await supabaseAdmin.rpc(
      "resize_hermes_instance_allocation",
      {
        p_instance_id: id,
        p_user_id: userId,
        p_cpu: spec.cpuLimit,
        p_ram_mb: spec.ramLimitMb,
        p_operation_id: resizeOperationId,
        ...proxmoxPlacementRpcPolicy(process.env),
      }
    );
    if (allocationError) {
      const conflict = allocationError.code === "P0058" || /capacity|already in progress/i.test(allocationError.message);
      return apiError(
        conflict ? "The selected host does not have enough remaining capacity for this allocation." : "Could not reserve the resized allocation.",
        conflict ? 409 : 503,
      );
    }
    const allocation = allocationUpdated as { status?: unknown; hostConfigApplied?: unknown } | null;
    const allocationStatus = allocation?.status;
    if (allocationStatus === "not_found") return apiError("Instance not found", 404);
    if (allocationStatus !== "claimed" && allocationStatus !== "reused") {
      return apiError("Could not reserve the resized allocation.", 503);
    }
    hostConfigAlreadyApplied = allocationStatus === "reused" && allocation?.hostConfigApplied === true;
  }

  const preDispatchBlock = await readInstanceLiveMutationBlock(
    supabaseAdmin,
    id,
    instance,
    holder ? { cpu: spec.cpuLimit, ramMb: spec.ramLimitMb } : undefined,
    resizeOperationPersisted
      ? { operationId: resizeOperationId, cpu: spec.cpuLimit, ramMb: spec.ramLimitMb }
      : undefined
  );
  if (preDispatchBlock) {
    if (!holder && !storedResizeOperationId) {
      const { error: rbErr } = await supabaseAdmin.rpc("rollback_hermes_instance_resize_allocation", {
        p_instance_id: id, p_user_id: userId, p_operation_id: resizeOperationId,
      });
      if (rbErr) {
        log.error("instance resize pre-dispatch rollback failed", rbErr, {
          source: "instances", route: "/api/instances/[id]/resize", method: "PATCH", instanceId: id, userId, failureType: "instance_resize_rollback_failed",
        });
      }
    }
    return apiError(preDispatchBlock, 409);
  }

  let result: Awaited<ReturnType<typeof resizeProxmoxVm>> | null = null;
  if (!hostConfigAlreadyApplied) {
    let hostConfig: ReturnType<typeof getProxmoxHostRoutingConfigFromInfrastructure>;
    try {
      hostConfig = getProxmoxHostRoutingConfigFromInfrastructure(infrastructure, { host_id: instance.host_id ?? null });
    } catch (routingErr) {
      if (resizeOperationPersisted && !storedResizeOperationId) {
        const { error: rbErr } = await supabaseAdmin.rpc("rollback_hermes_instance_resize_allocation", {
          p_instance_id: id, p_user_id: userId, p_operation_id: resizeOperationId,
        });
        if (rbErr) {
          log.error("instance resize routing-failure rollback failed", rbErr, {
            source: "instances", route: "/api/instances/[id]/resize", method: "PATCH", instanceId: id, userId, failureType: "instance_resize_rollback_failed",
          });
        }
      }
      log.error("instance resize host routing failed", routingErr instanceof Error ? routingErr : new Error(String(routingErr)), {
        source: "instances", route: "/api/instances/[id]/resize", method: "PATCH", instanceId: id, userId, failureType: "instance_resize_routing_failed",
      });
      return apiError("Could not resolve host routing for resize.", 500);
    }
    try {
      result = await resizeProxmoxVm({
        vmid: infrastructure.vmid,
        expectedInstanceId: instance.id,
        node: infrastructure.node,
        cpuLimit: spec.cpuLimit,
        memoryMb: spec.ramLimitMb,
        cpuUnits: priorityToCpuUnits(priorityForResourceTier(tierKey)),
      }, { hostConfig });
    } catch (resizeErr) {
      log.error("instance resize threw unexpectedly; allocation remains reserved", resizeErr instanceof Error ? resizeErr : new Error(String(resizeErr)), {
        source: "instances", route: "/api/instances/[id]/resize", method: "PATCH", instanceId: id, userId, failureType: "instance_resize_unexpected_throw",
      });
      return apiError("Resize failed unexpectedly. Please retry.", 500);
    }
  }

  const vmConfigApplied = hostConfigAlreadyApplied
    || (result !== null && (result.ok || result.stdout.includes(PROXMOX_RESIZE_VM_CONFIG_APPLIED_MARKER)));
  if (resizeOperationPersisted) {
    if (vmConfigApplied) {
      if (!hostConfigAlreadyApplied) {
        const { data: hostApplicationRecorded, error: hostApplicationError } = await supabaseAdmin.rpc(
          "mark_hermes_instance_resize_host_config_applied",
          { p_instance_id: id, p_user_id: userId, p_operation_id: resizeOperationId }
        );
        if (hostApplicationError || hostApplicationRecorded !== true) {
          log.error("instance resize host application record failed", hostApplicationError ?? new Error("resize operation fence mismatch"), {
            source: "instances",
            route: "/api/instances/[id]/resize",
            method: "PATCH",
            instanceId: id,
            userId,
            failureType: "instance_resize_host_application_record_failed",
          });
        }
      }
      const { data: completed, error: completionError } = await supabaseAdmin.rpc(
        "complete_hermes_instance_resize_allocation",
        { p_instance_id: id, p_user_id: userId, p_operation_id: resizeOperationId }
      );
      if (completionError || completed !== true) {
        log.error("instance resize allocation completion failed", completionError ?? new Error("resize operation fence mismatch"), {
          source: "instances",
          route: "/api/instances/[id]/resize",
          method: "PATCH",
          instanceId: id,
          userId,
          failureType: "instance_resize_allocation_completion_failed",
        });
        return apiError("Resize completed on the host, but its allocation could not be finalized. Retry the repair before launching more agents.", 500);
      }
    } else if (result !== null && !isProxmoxResizeOutcomeIndeterminateConservative(result)) {
      const { data: rolledBack, error: rollbackError } = await supabaseAdmin.rpc(
        "rollback_hermes_instance_resize_allocation",
        { p_instance_id: id, p_user_id: userId, p_operation_id: resizeOperationId }
      );
      if (rollbackError || rolledBack !== true) {
        log.error("instance resize allocation rollback failed", rollbackError ?? new Error("resize operation fence mismatch"), {
          source: "instances",
          route: "/api/instances/[id]/resize",
          method: "PATCH",
          instanceId: id,
          userId,
          failureType: "instance_resize_allocation_rollback_failed",
        });
      }
    } else if (result !== null) {
      log.error("instance resize outcome is indeterminate; allocation remains reserved", new Error(String(result.error || result.stderr || "resize outcome unavailable")), {
        source: "instances",
        route: "/api/instances/[id]/resize",
        method: "PATCH",
        instanceId: id,
        userId,
        failureType: "instance_resize_outcome_indeterminate",
      });
    }
  }

  if (result !== null && !result.ok) {
    log.error("instance resize host script failed", new Error(String(result.error || result.stderr || "unknown")), {
      source: "instances",
      route: "/api/instances/[id]/resize",
      method: "PATCH",
      instanceId: id,
      userId,
      failureType: "instance_resize_failed",
    });
    return apiError("Failed to apply VM resize on host.", 500);
  }

  return apiSuccess({
    instance_id: id,
    tier: tierKey,
    cpu_limit: spec.cpuLimit,
    ram_limit_mb: spec.ramLimitMb,
    output: (result?.stdout ?? "").split("\n").filter(Boolean).slice(-3),
  });
}

/**
 * POST /api/instances/[id]/resize
 *
 * Owner-driven "fix my caps" — re-applies tier from `applyTierChange` so
 * any drift between the user's tier and the VM's actual caps gets healed.
 * Idempotent.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (!supabaseAdmin) return apiError("Database not configured", 500);

  const { data: instance, error } = await supabaseAdmin
    .from("hermes_instances")
    .select("user_id, resource_tier, seat_funding")
    .eq("id", id)
    .eq("user_id", userId)
    .neq("status", "deleted")
    .single();

  if (error || !instance) return apiError("Instance not found", 404);

  const holderSeats = instance.seat_funding === "holder";
  let newTier: TierKey = "credit_base";
  if (holderSeats) {
    const { data, error } = await supabaseAdmin.rpc("holder_admission_state", { p_user_id: userId });
    if (error) return apiError("Could not verify the token-holder reservation.", 503);
    if (data?.state !== "admitted" || !["power", "pro"].includes(data.tier)) {
      return apiError("An active holder reservation is required to reapply these caps.", 409);
    }
    newTier = data.tier === "power" ? "fleet" : "operator";
  } else {
    let effectiveSub: Awaited<ReturnType<typeof resolveEffectiveSubscription>>;
    try {
      effectiveSub = await resolveEffectiveSubscription(userId, { throwOnQueryError: true });
    } catch {
      return apiError("Could not verify your current subscription tier.", 503);
    }
    const plan = effectiveSub?.plan;
    newTier =
      plan === "command" || plan === "fleet" || plan === "operator"
        ? plan
        : "credit_base";
  }
  const outcome = await applyTierChange({
    userId,
    newTier,
    holderSeats,
    source: "manual",
    reason: `manual resize on instance ${id}`,
  });

  return apiSuccess(outcome);
}
