import type { CloudHolderTierKey } from "@/lib/billing/cloud-holder-tiers";

export interface ThirdPartyWorkRuntime {
  key: "nuphos" | "rerun";
  name: string;
  upstreamRepo: string;
  upstreamLicense: string;
  distribution: "external_unbundled";
  requiresRealComputer: true;
  minCloudHolderTierForOwnMachine: CloudHolderTierKey;
  tagline: string;
  summary: string;
  highlights: readonly [string, string, string];
}

/**
 * Unbundled third-party Work Agent / Team Hub runtimes.
 *
 * Per OPEN-SOURCE-BOUNDARY.md, these run unmodified on the user's own computer
 * (via Home-Machine Relay / My Cloud at Builder+) or on a Hivra Cloud VM
 * (Pro/Power/Command). No upstream source is copied into Hivra's Apache-2.0
 * dashboard.
 */
export const THIRD_PARTY_WORK_RUNTIMES: readonly ThirdPartyWorkRuntime[] = [
  {
    key: "nuphos",
    name: "Nuphos",
    upstreamRepo: "nuphos/nuphos",
    upstreamLicense: "Custom (upstream)",
    distribution: "external_unbundled",
    requiresRealComputer: true,
    minCloudHolderTierForOwnMachine: "builder",
    tagline: "Shared team chats powered by your Claude Code or Codex subscription.",
    summary:
      "Always-on team agent workspace with human-in-the-loop approval cards and scoped credentials. Runs on your own computer via Home-Machine Relay or on a Hivra Cloud VM.",
    highlights: [
      "Shared team threads with persistent AI coworkers",
      "Approval cards before shell or infra changes",
      "Plugs into your existing Claude Code or Codex plan",
    ],
  },
  {
    key: "rerun",
    name: "Rerun",
    upstreamRepo: "rerun-build/rerun",
    upstreamLicense: "AGPL-3.0",
    distribution: "external_unbundled",
    requiresRealComputer: true,
    minCloudHolderTierForOwnMachine: "builder",
    tagline: "AI coworker board with routines, approval gates, and 200+ integrations.",
    summary:
      "Self-hostable multi-agent operations workspace with coworker boards, scheduled routines, and MCP integrations. Installed directly from upstream on your computer.",
    highlights: [
      "Unified coworker dashboard and live task visibility",
      "Routines, approvals, and 200+ tool integrations",
      "Runs unmodified from upstream on your own machine or Hivra VM",
    ],
  },
] as const;

export function getThirdPartyWorkRuntime(key: string): ThirdPartyWorkRuntime | null {
  return THIRD_PARTY_WORK_RUNTIMES.find((r) => r.key === key) ?? null;
}
