/**
 * Hivra — AUTHORITATIVE agent-slot + scheduling-priority source.
 *
 * Pre-flight V4 found slot counts had drifted across three registries
 * (subscription/plans.ts = 999, hivra/agent-catalog.ts = 2/4, hivra/agent-api.ts
 * = 2/4/8). This is now the single source of truth; the Hermes plans, the Hivra
 * catalog, and the Hivra API all import it so they can never drift again.
 *
 * Locked by Ash 2026-06-05: Free 1 / Pro 3 / Power 5 / Command 8 (internal-only).
 *
 * Slots cap DEPLOYMENT COUNT. CPU/RAM budget (PLANS.totalCpu/totalRam, the pool)
 * caps total resources. One agent = one isolated VM (architecture lock v1.1).
 */

// Keyed by INTERNAL plan keys (the marketing names Pro/Power map to operator/fleet).
export const AGENT_SLOTS = {
  free: 1,
  operator: 8, // "Pro" (pooled across 2 vCPU / 4 GB / 40 GB SSD)
  fleet: 16, // "Power" (pooled across 4 vCPU / 8 GB / 100 GB SSD)
  command: 40, // "Command" (pooled across 16 vCPU / 32 GB / 320 GB SSD)
} as const;

// Scheduling priority (Phase 5): cgroup CPU weight tier. 0 = lowest .. 2 = highest.
export const SCHEDULING_PRIORITY = {
  free: 0,
  operator: 1,
  fleet: 2,
  command: 2,
} as const;

// hermes_instances.resource_tier uses credit_base for the Free tier.
const RESOURCE_TIER_PRIORITY: Record<string, number> = {
  credit_base: SCHEDULING_PRIORITY.free,
  operator: SCHEDULING_PRIORITY.operator,
  fleet: SCHEDULING_PRIORITY.fleet,
  command: SCHEDULING_PRIORITY.command,
};

export function priorityForResourceTier(tier: string | null | undefined): number {
  return RESOURCE_TIER_PRIORITY[tier ?? ""] ?? SCHEDULING_PRIORITY.free;
}
