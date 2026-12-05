export type Capability =
  | "self_host_updates"
  | "support_bundle"
  | "remote_mcp"
  | "proxmox_api_token"
  | "host_posture"
  | "console_lock"
  | "managed_compute"
  | "team_sso"
  | "custom_domains";

export type LimitKey = "hosts" | "computers" | "mcp_tokens";

export interface EntitlementContext {
  edition: "self-hosted" | "hosted";
  accountId: string;
  roles?: readonly string[];
}

export interface EntitlementEvaluator {
  hasCapability(context: EntitlementContext, capability: Capability): boolean;
  getLimit(context: EntitlementContext, limit: LimitKey): number | null;
}

const SELF_HOST_CORE_CAPABILITIES = new Set<Capability>([
  "self_host_updates",
  "support_bundle",
  "remote_mcp",
  "proxmox_api_token",
  "host_posture",
  "console_lock",
]);

export const SelfHostedEntitlementEvaluator: EntitlementEvaluator = {
  hasCapability(_context, capability) {
    return SELF_HOST_CORE_CAPABILITIES.has(capability);
  },
  getLimit() {
    return null; // Unlimited on self-hosted installations
  },
};

let activeEvaluator: EntitlementEvaluator = SelfHostedEntitlementEvaluator;

export function registerEntitlementEvaluator(evaluator: EntitlementEvaluator): void {
  activeEvaluator = evaluator;
}

export function resetEntitlementEvaluator(): void {
  activeEvaluator = SelfHostedEntitlementEvaluator;
}

export function hasCapability(context: EntitlementContext, capability: Capability): boolean {
  return activeEvaluator.hasCapability(context, capability);
}

export function getLimit(context: EntitlementContext, limit: LimitKey): number | null {
  return activeEvaluator.getLimit(context, limit);
}
