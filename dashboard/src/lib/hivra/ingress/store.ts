import "server-only";

// hivra_agent_ingress reads and writes for the per-agent cutover. Service
// role only. Every write made during an enable or rollback is conditioned on
// the caller's lease, so a run that lost its lease cannot overwrite a newer
// one. No credential is ever written here.

import { supabaseAdmin } from "@/lib/supabase";
import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import type { AgentIngressMode, AgentIngressPhase } from "@/lib/hivra/ingress/config";

export const INGRESS_LEASE_MS = 10 * 60 * 1000;

export interface AgentIngressRow {
  agent_id: string;
  vmid: number;
  host_id: string;
  mode: AgentIngressMode | string;
  phase: AgentIngressPhase | string;
  metrics_port: number | null;
  generation: number;
  last_error: string | null;
  lease_id: string | null;
  lease_expires_at: string | null;
  updated_at: string | null;
  wake_ssh_session_until?: string | null;
  wake_ssh_session_generation?: number | null;
  wake_host_slot_release_until?: string | null;
  wake_host_slot_release_generation?: number | null;
}

export type IngressPatch = Partial<Pick<AgentIngressRow, "mode" | "phase" | "metrics_port" | "generation" | "last_error" | "vmid" | "host_id">>;

const COLUMNS = "agent_id, vmid, host_id, mode, phase, metrics_port, generation, last_error, lease_id, lease_expires_at, updated_at, wake_ssh_session_until, wake_ssh_session_generation";

function db() {
  if (!supabaseAdmin) throw new Error("database_unavailable");
  return supabaseAdmin;
}

/** The agent's ingress row, or null when it has none. Throws when it cannot be read. */
export async function readAgentIngressRow(agentId: string): Promise<AgentIngressRow | null> {
  const columns = isCanonicalGitCanaryDeployment()
    ? `${COLUMNS}, wake_host_slot_release_until, wake_host_slot_release_generation`
    : COLUMNS;
  const { data, error } = await db().from("hivra_agent_ingress").select(columns).eq("agent_id", agentId).maybeSingle();
  if (error) throw new Error("ingress_read_failed");
  return (data as AgentIngressRow | null) ?? null;
}

/** Creates a guest-mode row when there is none. Leaves an existing row alone. */
export async function ensureAgentIngressRow(input: { agentId: string; vmid: number; hostId: string }): Promise<void> {
  const { error } = await db().from("hivra_agent_ingress").upsert(
    { agent_id: input.agentId, vmid: input.vmid, host_id: input.hostId, mode: "guest", phase: "none" },
    { onConflict: "agent_id", ignoreDuplicates: true },
  );
  if (error) throw new Error("ingress_write_failed");
}

/** Takes the lease when it is free or expired. False when another run holds it. */
export async function claimAgentIngressLease(input: { agentId: string; leaseId: string; nowMs?: number }): Promise<boolean> {
  const now = input.nowMs ?? Date.now();
  const nowIso = new Date(now).toISOString();
  const patch = {
    lease_id: input.leaseId,
    lease_expires_at: new Date(now + INGRESS_LEASE_MS).toISOString(),
    updated_at: nowIso,
  };
  // Two-branch atomic CAS avoids PostgREST < v14.4 (#3707/#4619) PATCH + .or() + .select() 42703.
  const first = await db().from("hivra_agent_ingress")
    .update(patch)
    .eq("agent_id", input.agentId)
    .is("lease_id", null)
    .select("agent_id");
  if (first.error) throw new Error("ingress_lease_failed");
  if (Array.isArray(first.data) && first.data.length === 1) return true;
  const second = await db().from("hivra_agent_ingress")
    .update(patch)
    .eq("agent_id", input.agentId)
    .lt("lease_expires_at", nowIso)
    .select("agent_id");
  if (second.error) throw new Error("ingress_lease_failed");
  return Array.isArray(second.data) && second.data.length === 1;
}

/**
 * Writes a patch while the lease is still ours, and renews the lease (an empty
 * patch only renews it), so a long enable or rollback never runs past it.
 * False when it is not ours.
 */
export async function updateAgentIngressUnderLease(input: { agentId: string; leaseId: string; patch: IngressPatch; nowMs?: number }): Promise<boolean> {
  const now = input.nowMs ?? Date.now();
  const { data, error } = await db().from("hivra_agent_ingress")
    .update({
      ...input.patch,
      lease_expires_at: new Date(now + INGRESS_LEASE_MS).toISOString(),
      updated_at: new Date(now).toISOString(),
    })
    .eq("agent_id", input.agentId)
    .eq("lease_id", input.leaseId)
    .select("agent_id");
  if (error) return false;
  return Array.isArray(data) && data.length === 1;
}

/** Gives the lease back (with a last patch). Never throws. */
export async function releaseAgentIngressLease(input: { agentId: string; leaseId: string; patch?: IngressPatch }): Promise<boolean> {
  try {
    const { data, error } = await db().from("hivra_agent_ingress")
      .update({ ...(input.patch ?? {}), lease_id: null, lease_expires_at: null, updated_at: new Date().toISOString() })
      .eq("agent_id", input.agentId)
      .eq("lease_id", input.leaseId)
      .select("agent_id");
    return !error && Array.isArray(data) && data.length === 1;
  } catch {
    return false;
  }
}

/** Metrics ports other agents on this host hold. */
export async function listHostMetricsPorts(hostId: string, exceptAgentId: string): Promise<number[]> {
  const { data, error } = await db().from("hivra_agent_ingress")
    .select("agent_id, metrics_port")
    .eq("host_id", hostId)
    .not("metrics_port", "is", null);
  if (error) throw new Error("ingress_read_failed");
  return ((data ?? []) as Array<{ agent_id: string; metrics_port: number | null }>)
    .filter((row) => row.agent_id !== exceptAgentId && typeof row.metrics_port === "number")
    .map((row) => row.metrics_port as number);
}

/** Removes the agent's row (after its host side is gone). Never throws. */
export async function deleteAgentIngressRow(agentId: string): Promise<boolean> {
  try {
    const { error } = await db().from("hivra_agent_ingress").delete().eq("agent_id", agentId);
    return !error;
  } catch {
    return false;
  }
}

/** Whether an enable or rollback is running for this row now (sleep must not touch the agent then). */
export function ingressLeaseHeld(row: Pick<AgentIngressRow, "lease_id" | "lease_expires_at"> | null | undefined, nowMs = Date.now()): boolean {
  if (!row?.lease_id || !row.lease_expires_at) return false;
  const until = Date.parse(row.lease_expires_at);
  return Number.isFinite(until) && until > nowMs;
}
