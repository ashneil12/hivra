import "server-only";

import { supportsCloudComputerExecRow } from "@/lib/hivra/cloud-computer-exec";
import {
  cancelQueuedLanHostCommand,
  getLanHostCommandById,
  type LanHostCommandSummary,
} from "@/lib/infrastructure/lan-hosts";
import { supabaseAdmin } from "@/lib/supabase";

export class FleetHttpError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "FleetHttpError";
    this.statusCode = statusCode;
  }
}

export function isSafeHttpProxyPath(rawPath: string): boolean {
  if (!rawPath || !rawPath.startsWith("/") || rawPath.length > 2048) {
    return false;
  }
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code <= 0x20 || code >= 0x7f) {
      return false;
    }
  }
  return true;
}

export function isUniqueConstraintViolation(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  return error.code === "23505" || String(error.message || "").toLowerCase().includes("duplicate key");
}

export async function assertOwnedHostIds(userId: string, hostIds: Array<string | null | undefined>): Promise<void> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const uniqueIds = Array.from(new Set(hostIds.filter((id): id is string => typeof id === "string" && id.length > 0)));
  if (uniqueIds.length === 0) return;

  const { data, error } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id")
    .eq("user_id", userId)
    .neq("status", "revoked")
    .in("id", uniqueIds);

  if (error) {
    throw new Error(`Failed to verify host ownership: ${error.message}`);
  }
  const foundIds = new Set((data ?? []).map((row) => String((row as { id: unknown }).id)));
  for (const id of uniqueIds) {
    if (!foundIds.has(id)) {
      throw new FleetHttpError(404, "Referenced host node not found.");
    }
  }
}

export async function assertOwnedComputerId(userId: string, computerId: string): Promise<string> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select("id, name, computer_substrate, gvisor_sandbox_id, vmid, infrastructure_binding_token_enforced")
    .eq("user_id", userId)
    .neq("status", "deleted")
    .eq("id", computerId)
    .maybeSingle();
  if (error) throw new Error(`Failed to verify computer ownership: ${error.message}`);
  if (!data?.id) throw new FleetHttpError(404, "Referenced cloud computer not found.");
  if (!supportsCloudComputerExecRow(data as Record<string, unknown>)) {
    throw new FleetHttpError(409, "This cloud computer does not support Private Preview proxying.");
  }
  return String((data as { name?: unknown }).name || computerId);
}

export async function waitForHostCommandResult(
  userId: string,
  hostId: string,
  commandId: string,
  waitMs = 12_000,
): Promise<LanHostCommandSummary | null> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const found = await getLanHostCommandById(userId, hostId, commandId);
    if (found && ["completed", "failed", "timed_out", "cancelled"].includes(found.status)) {
      return found;
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  await cancelQueuedLanHostCommand(userId, hostId, commandId).catch(() => undefined);
  return null;
}
