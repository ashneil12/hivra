import type { SupabaseClient } from "@supabase/supabase-js";

import { log } from "@/lib/logger";

import { AgentNetworkError } from "./store";

export const SHARED_MEMORY_CONSENT_VERSION = "2026-12-01-v1";

const SOURCE = "agent-network-brain-consent";

interface RpcError {
  code?: string;
  message?: string;
}

function statusFor(code: string | undefined): number {
  switch (code) {
    case "HN403":
      return 403;
    case "HN404":
      return 404;
    case "HN409":
    case "23505":
      return 409;
    case "HN422":
    case "23514":
    case "23502":
    case "23503":
      return 422;
    default:
      return 500;
  }
}

function fail(operation: string, error: RpcError): never {
  const status = statusFor(error.code);
  log.warn(`${operation} failed`, { source: SOURCE, failureType: error.code, dbMessage: error.message });
  throw new AgentNetworkError(
    status >= 500
      ? `${operation} failed`
      : (error.message ?? `${operation} was refused`).replace(/^(?:hivra_net|hivra_brain):\s*/, ""),
    status,
    error.code
  );
}

/**
 * Records explicit owner consent for personal Shared Memory, enables the
 * personal org network, records brain responsibility, and appends an audit
 * entry. Returns the personal organization id.
 */
export async function optInPersonalSharedMemory(
  db: SupabaseClient,
  input: {
    userId: string;
    consentVersion?: string;
    autoJoin?: boolean;
  }
): Promise<string> {
  const { data, error } = await db.rpc("hivra_brain_opt_in_personal", {
    p_user_id: input.userId,
    p_consent_version: input.consentVersion ?? SHARED_MEMORY_CONSENT_VERSION,
    p_auto_join: input.autoJoin ?? true,
  });
  if (error) fail("opt in personal shared memory", error as RpcError);
  return data as string;
}

/**
 * Disables or pauses Shared Memory for a personal account. Returns the
 * personal organization id, or null if the user has no personal organization.
 */
export async function optOutPersonalSharedMemory(
  db: SupabaseClient,
  input: {
    userId: string;
    pauseOnly?: boolean;
  }
): Promise<string | null> {
  const { data, error } = await db.rpc("hivra_brain_opt_out_personal", {
    p_user_id: input.userId,
    p_pause_only: input.pauseOnly ?? false,
  });
  if (error) fail("opt out personal shared memory", error as RpcError);
  return (data as string | null) ?? null;
}

/**
 * Ensures an auto-joined personal agent has ceiling write access to the
 * personal organization's shared `org` source. Idempotent; returns the current
 * policy revision.
 */
export async function grantPersonalAgentOrgWrite(
  db: SupabaseClient,
  input: {
    orgId: string;
    principalId: string;
    actorUserId: string;
  }
): Promise<number> {
  const { data, error } = await db.rpc("hivra_brain_grant_personal_agent_org_write", {
    p_org_id: input.orgId,
    p_principal_id: input.principalId,
    p_actor_user_id: input.actorUserId,
  });
  if (error) fail("grant personal agent org write", error as RpcError);
  return Number(data);
}
