import "server-only";

import type { CloudHolderTierKey } from "@/lib/billing/cloud-holder-tiers";
import { resolveHolderPerks } from "@/lib/billing/holder-perks";
import { issueConnectorConfig } from "./host-relay";

const PAID_RELAY_PLANS = new Set(["operator", "fleet", "command"]);
const ACTIVE_STATUSES = new Set(["active", "trialing", "past_due", "grace"]);

/**
 * Home-Machine Relay access (services/host-relay-worker + host-connector):
 * - Unlocked for Builder ($25) cloud holders and any active paid/trial plan.
 * - Not included on Starter ($5) or unentitled accounts.
 */
export function canUseHomeMachineRelay(params: {
  plan?: string | null;
  subscriptionStatus?: string | null;
  cloudHolderTier?: CloudHolderTierKey | null;
}): boolean {
  if (params.cloudHolderTier === "builder") return true;
  const plan = params.plan?.trim().toLowerCase() ?? "";
  const status = params.subscriptionStatus?.trim().toLowerCase() ?? "";
  return PAID_RELAY_PLANS.has(plan) && ACTIVE_STATUSES.has(status);
}

export async function resolveHostRelayEntitlement(userId: string): Promise<{
  allowed: boolean;
  source: "paid" | "builder_holder" | "none";
}> {
  const perks = await resolveHolderPerks(userId);
  if (perks.paidPlan) return { allowed: true, source: "paid" };
  if (perks.cloudTier === "builder") return { allowed: true, source: "builder_holder" };
  return { allowed: false, source: "none" };
}

/**
 * Builds the `--outbound` enrollment invocation using the derived per-connection
 * connector config (never exposes `HOST_RELAY_SECRET`).
 */
export function buildOutboundEnrollmentCommand(params: {
  baseCommand: string;
  connectionId: string;
  generation: number;
}): {
  command: string;
  connectorConfig: ReturnType<typeof issueConnectorConfig>;
} {
  const connectorConfig = issueConnectorConfig(params.connectionId, params.generation);
  const trimmed = params.baseCommand.trim();
  const command = trimmed.includes("--outbound") ? trimmed : `${trimmed} --outbound`;
  return { command, connectorConfig };
}
