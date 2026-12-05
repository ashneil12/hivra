import type { LogIpMaskMode } from "@/lib/security/log-filters";

export type DaemonUpdateMode = "automatic" | "approve" | "pinned";
export type HostEgressMode = "open" | "allowlist" | "offline";

export interface HostPolicySettings {
  daemonUpdates: DaemonUpdateMode;
  pinnedDaemonVersion: string | null;
  logIpMasking: LogIpMaskMode;
  allowAgents: boolean;
  allowedWorkspaceRoots: string[];
  batteryFloorPercent: number;
  egressMode: HostEgressMode;
  egressAllowlist: string[];
}

export interface HostPolicyRule {
  field: "tag" | "provider" | "region" | "platform";
  value: string;
}

export interface HostPolicyRecord {
  id: string;
  name: string;
  isDefault: boolean;
  position: number;
  matchRules: HostPolicyRule[];
  settings: HostPolicySettings;
}

export interface HostPolicySubject {
  id: string;
  policyId?: string | null;
  tags?: string[];
  provider?: string | null;
  region?: string | null;
  platform?: string | null;
}

export const DEFAULT_HOST_POLICY_SETTINGS: HostPolicySettings = {
  daemonUpdates: "automatic",
  pinnedDaemonVersion: null,
  logIpMasking: "off",
  allowAgents: true,
  allowedWorkspaceRoots: [],
  batteryFloorPercent: 25,
  egressMode: "open",
  egressAllowlist: [],
};

export function policyMatchesHost(policy: HostPolicyRecord, host: HostPolicySubject): boolean {
  if (!policy.matchRules.length) return false;
  return policy.matchRules.every((rule) => {
    const target = rule.value.trim().toLowerCase();
    if (!target) return false;
    switch (rule.field) {
      case "tag":
        return (host.tags ?? []).some((t) => t.trim().toLowerCase() === target);
      case "provider":
        return (host.provider ?? "").trim().toLowerCase() === target;
      case "region":
        return (host.region ?? "").trim().toLowerCase() === target;
      case "platform":
        return (host.platform ?? "").trim().toLowerCase() === target;
      default:
        return false;
    }
  });
}

export function resolveHostPolicy(
  host: HostPolicySubject,
  policies: readonly HostPolicyRecord[],
): { policy: HostPolicyRecord | null; settings: HostPolicySettings; source: "host" | "rule" | "default" | "builtin" } {
  if (host.policyId) {
    const direct = policies.find((p) => p.id === host.policyId);
    if (direct) return { policy: direct, settings: direct.settings, source: "host" };
  }

  const ruled = [...policies]
    .filter((p) => !p.isDefault && p.matchRules.length > 0)
    .sort((a, b) => a.position - b.position);
  for (const candidate of ruled) {
    if (policyMatchesHost(candidate, host)) {
      return { policy: candidate, settings: candidate.settings, source: "rule" };
    }
  }

  const def = policies.find((p) => p.isDefault);
  if (def) return { policy: def, settings: def.settings, source: "default" };
  return { policy: null, settings: DEFAULT_HOST_POLICY_SETTINGS, source: "builtin" };
}
