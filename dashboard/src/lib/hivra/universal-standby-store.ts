import { supabaseAdmin } from "@/lib/supabase";

export type UniversalStandbySlotStatus =
  | "staging"
  | "ready"
  | "claimed"
  | "assigned"
  | "retiring"
  | "retired";

export interface UniversalStandbySlot {
  id: string;
  host: string;
  vmid: number;
  private_ip: string;
  base_image_sha256: string;
  provisioner_version: string;
  status: UniversalStandbySlotStatus;
  fencing_epoch: number;
  claimed_by_operation_id: string | null;
  assigned_agent_id: string | null;
  created_at: string;
  updated_at: string;
}

export function isUniversalStandbyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HIVRA_UNIVERSAL_STANDBY_ENABLED?.trim() === "1";
}

export function resolveUniversalBaseImageSha256(env: NodeJS.ProcessEnv = process.env): string | null {
  const sha = env.HIVRA_UNIVERSAL_BASE_IMAGE_SHA256?.trim().toLowerCase() ?? "";
  return /^[0-9a-f]{64}$/.test(sha) ? sha : null;
}

export async function readUniversalStandbySlots(
  host: string,
  status?: UniversalStandbySlotStatus,
): Promise<UniversalStandbySlot[]> {
  if (!supabaseAdmin) return [];
  const { data, error } = await supabaseAdmin.rpc("read_hivra_universal_standby", {
    p_host: host,
    p_status: status ?? null,
  });
  if (error || !Array.isArray(data)) return [];
  return data as UniversalStandbySlot[];
}

export async function claimUniversalStandbySlot(input: {
  host: string;
  operationId: string;
  baseImageSha256?: string | null;
}): Promise<UniversalStandbySlot | null> {
  if (!supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin.rpc("claim_hivra_universal_standby", {
    p_host: input.host,
    p_operation_id: input.operationId,
    p_base_image_sha256: input.baseImageSha256 ?? null,
  });
  if (error || !Array.isArray(data) || data.length === 0) return null;
  return data[0] as UniversalStandbySlot;
}

export async function assignUniversalStandbySlot(input: {
  slotId: string;
  operationId: string;
  agentId: string;
}): Promise<UniversalStandbySlot | null> {
  if (!supabaseAdmin) return null;
  const { data, error } = await supabaseAdmin.rpc("assign_hivra_universal_standby", {
    p_slot_id: input.slotId,
    p_operation_id: input.operationId,
    p_agent_id: input.agentId,
  });
  if (error || !Array.isArray(data) || data.length === 0) return null;
  return data[0] as UniversalStandbySlot;
}
