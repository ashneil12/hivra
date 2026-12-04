import { resolveEffectiveSubscription } from "@/lib/billing/instance-entitlement";
import type { supabaseAdmin } from "@/lib/supabase";

export type PurgeCandidate = {
  id: string;
  user_id: string;
  name: string;
  hetzner_server_id: number | null;
  host_id: string | null;
  config: Record<string, unknown> | null;
  infrastructure_provider: "hetzner" | "proxmox" | null;
  proxmox_node: string | null;
  proxmox_vmid: number | null;
  ipv4_address: string | null;
  gateway_url: string | null;
  subdomain: string | null;
  status: string | null;
  lifecycle_state: string | null;
  resource_tier: string | null;
  cpu_limit: number | null;
  ram_limit: number | null;
  disk_size_gb: number | null;
  created_at: string | null;
  last_lifecycle_transition_at: string | null;
  scheduled_deletion_at: string | null;
  entitlement_state: string | null;
  deleted_at?: string | null;
};

export type PurgeResultEntry = {
  id: string;
  name: string;
  success: boolean;
  error?: string;
};

/**
 * Snapshot the meaningful fields of a row right before destroy. Read by
 * support/ops on user request to restore profile config + names when a
 * user re-signs up after auto-deletion. See migration
 * 20260509080000_instance_deletion_archives for the table.
 */
export function buildArchivePayload(instance: PurgeCandidate): Record<string, unknown> {
  return {
    name: instance.name,
    subdomain: instance.subdomain,
    gateway_url: instance.gateway_url,
    infrastructure_provider: instance.infrastructure_provider,
    proxmox_node: instance.proxmox_node,
    proxmox_vmid: instance.proxmox_vmid,
    host_id: instance.host_id,
    hetzner_server_id: instance.hetzner_server_id,
    ipv4_address: instance.ipv4_address,
    config: instance.config,
    resource_tier: instance.resource_tier,
    cpu_limit: instance.cpu_limit,
    ram_limit: instance.ram_limit,
    disk_size_gb: instance.disk_size_gb,
    created_at: instance.created_at,
    last_lifecycle_transition_at: instance.last_lifecycle_transition_at,
    scheduled_deletion_at: instance.scheduled_deletion_at,
    status_at_deletion: instance.status,
    lifecycle_state_at_deletion: instance.lifecycle_state,
    entitlement_state_at_deletion: instance.entitlement_state,
  };
}

/**
 * Inferred deletion reason for the audit trail. The purge-expired cron
 * handles two intake paths: scheduled_for_deletion (which the
 * stale-suspended sweeper sets via the auto-idle policy) and the legacy
 * stranded-deleted repair branch.
 */
export function inferDeletionReason(instance: PurgeCandidate): string {
  if (instance.status === "deleted") return "stranded_deleted_repair";
  if (instance.lifecycle_state === "suspended") {
    return instance.entitlement_state === "ok"
      ? "auto_idle_unexpected_paying_ok"
      : "auto_idle_suspended";
  }
  if (instance.status === "scheduled_for_deletion") return "scheduled_for_deletion";
  return "unknown";
}

/**
 * Compare-and-set claim on the row the sweep selected, run right before any
 * destroy. The candidates were read at the start of the run, and a payment can
 * restore a row in the meantime, so the claim only matches while the row still
 * has the status, lifecycle and deleted_at it was selected under (and a
 * scheduled row is still due). A restored row matches nothing and is skipped.
 */
export async function claimPurgeCandidate(
  db: NonNullable<typeof supabaseAdmin>,
  instance: PurgeCandidate,
  dueBeforeIso: string,
): Promise<string | null> {
  const claimedAt = new Date().toISOString();
  let query = db
    .from("hermes_instances")
    .update({ deleted_at: claimedAt, updated_at: claimedAt })
    .eq("id", instance.id);
  query =
    instance.status === null ? query.is("status", null) : query.eq("status", instance.status);
  query =
    instance.lifecycle_state === null
      ? query.is("lifecycle_state", null)
      : query.eq("lifecycle_state", instance.lifecycle_state);
  query = instance.deleted_at
    ? query.eq("deleted_at", instance.deleted_at)
    : query.is("deleted_at", null);
  if (instance.status === "scheduled_for_deletion") {
    query = query.lte("scheduled_deletion_at", dueBeforeIso);
  }
  const { data, error } = await query.select("id").maybeSingle();
  if (error) {
    throw new Error(`Failed to claim instance for purge: ${error.message || "unknown"}`);
  }
  return data != null ? claimedAt : null;
}

/** Undo a claim whose teardown did not finish, so the row is retried as before. */
export async function releasePurgeClaim(
  db: NonNullable<typeof supabaseAdmin>,
  instance: PurgeCandidate,
  claimedAt: string,
): Promise<boolean> {
  const { data, error } = await db
    .from("hermes_instances")
    .update({ deleted_at: instance.deleted_at ?? null, updated_at: new Date().toISOString() })
    .eq("id", instance.id)
    .eq("deleted_at", claimedAt)
    .select("id")
    .maybeSingle();
  return !error && data != null;
}

/**
 * An old Hermes computer kept for the undo window after its agent moved to the
 * official Hermes (config.movedTo, written by the move). Its deletion is
 * deliberate and not a lapse: an owner who pays must not stop it from being
 * deleted, and a payment must not bring it back (see restoreScheduledDeletions).
 */
export function isMovedAway(instance: PurgeCandidate): boolean {
  return (
    instance.status === "scheduled_for_deletion" &&
    Boolean((instance.config as { movedTo?: unknown } | null)?.movedTo)
  );
}

/**
 * Whether the owner of a scheduled row is entitled right now, on any lane
 * (Stripe including past_due in grace, Apple, token tiers), by the same
 * resolver the lapse checks use. null when the lookup failed.
 */
export async function ownerPaysNow(userId: string): Promise<boolean | null> {
  try {
    const effective = await resolveEffectiveSubscription(userId, { throwOnQueryError: true });
    return Boolean(effective && effective.plan !== "free");
  } catch {
    return null;
  }
}

/** Host/provider concurrency bucket key for bounded parallel purge execution. */
export function purgeHostKey(instance: PurgeCandidate): string {
  const infraHost = (instance.config as { infrastructure?: { host?: unknown } } | null)
    ?.infrastructure?.host;
  if (typeof infraHost === "string" && infraHost.trim()) {
    return `proxmox:${infraHost.trim()}`;
  }
  if (instance.proxmox_node?.trim()) {
    return `proxmox:${instance.proxmox_node.trim()}`;
  }
  if (instance.host_id?.trim()) {
    return `host:${instance.host_id.trim()}`;
  }
  if (instance.hetzner_server_id != null) {
    return "hetzner";
  }
  return "supabase";
}
