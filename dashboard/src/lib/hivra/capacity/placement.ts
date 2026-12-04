import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";
import { CAPACITY_READING_MAX_AGE_MS, hostCapacityAlertsEnabled } from "@/lib/hivra/capacity/classify";
import {
  evaluateDensityAdmission,
  isReclaimAwareAdmissionEnabled,
  type DensityAdmissionRequest,
} from "@/lib/hivra/capacity/density-admission";
import { readStoredCapacity } from "@/lib/hivra/capacity/sweep";

/**
 * Placement's use of the capacity readings: a new agent is not put on a host
 * whose latest reading is critical (or refused by reclaim-aware 4-wall density
 * admission when enabled), as long as another host can take it.
 *
 * Fails open everywhere. Flag off, no database, a failed query, no reading, an
 * old reading, or every host avoided: nothing is skipped and placement behaves
 * exactly as it did before.
 */

type EnvLike = Record<string, string | undefined>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the admin client is untyped here, as in the other sweeps
type Db = any;

export { CAPACITY_READING_MAX_AGE_MS };

export type DensityPlacementRefusal = {
  hostId: string;
  blockingWall: string;
  codes: string[];
};

export type CapacityAvoidanceResult = {
  excludedHostIds: string[];
  densityRefusals: DensityPlacementRefusal[];
};

export async function loadCapacityAvoidedHostIds(
  deps: { db?: Db; env?: EnvLike; now?: () => number; densityRequest?: DensityAdmissionRequest } = {},
): Promise<CapacityAvoidanceResult> {
  try {
    const env = deps.env ?? process.env;
    const alertsOn = hostCapacityAlertsEnabled(env);
    const densityOn = Boolean(deps.densityRequest) && isReclaimAwareAdmissionEnabled(env);
    if (!alertsOn && !densityOn) return { excludedHostIds: [], densityRefusals: [] };
    const db = deps.db ?? supabaseAdmin;
    if (!db) return { excludedHostIds: [], densityRefusals: [] };
    const { data, error } = await db
      .from("proxmox_hosts")
      .select("id, capacity_reading")
      .eq("status", "active");
    if (error || !Array.isArray(data) || data.length === 0) {
      return { excludedHostIds: [], densityRefusals: [] };
    }
    const now = (deps.now ?? Date.now)();
    const excludedHostIds: string[] = [];
    const densityRefusals: DensityPlacementRefusal[] = [];

    for (const row of data as Array<{ id: unknown; capacity_reading: unknown }>) {
      const reading = readStoredCapacity(row.capacity_reading);
      if (!reading) continue;
      const age = now - Date.parse(reading.at);
      if (!Number.isFinite(age) || age < 0 || age > CAPACITY_READING_MAX_AGE_MS) continue;
      const hostId = String(row.id);

      let avoid = alertsOn && reading.level === "critical";
      if (densityOn && deps.densityRequest && reading.densityHost) {
        const evaluation = evaluateDensityAdmission(reading.densityHost, deps.densityRequest, { env });
        if (!evaluation.admitted) {
          avoid = true;
          densityRefusals.push({
            hostId,
            blockingWall: evaluation.blockingWall,
            codes: evaluation.refusals.map((r) => r.code),
          });
        }
      }
      if (avoid) excludedHostIds.push(hostId);
    }

    // Every host avoided: skipping them all would only block the launch.
    if (excludedHostIds.length === data.length) {
      return { excludedHostIds: [], densityRefusals };
    }
    return { excludedHostIds, densityRefusals };
  } catch {
    return { excludedHostIds: [], densityRefusals: [] };
  }
}

export async function loadCapacityCriticalHostIds(
  deps: { db?: Db; env?: EnvLike; now?: () => number } = {},
): Promise<string[]> {
  const { excludedHostIds } = await loadCapacityAvoidedHostIds(deps);
  return excludedHostIds;
}

/**
 * Runs a placement first without critical or density-refused hosts, and again
 * with every host when that finds nothing, so a launch is never refused solely
 * because of a capacity reading. A forced host (sticky/pinned) is left alone.
 */
export async function selectAvoidingCriticalHosts<T extends { ok: boolean }>(
  select: (excludeTargetIds: string[] | undefined) => Promise<T>,
  options: {
    forced?: boolean;
    db?: Db;
    env?: EnvLike;
    now?: () => number;
    densityRequest?: DensityAdmissionRequest;
  } = {},
): Promise<T> {
  const { excludedHostIds, densityRefusals } = options.forced
    ? { excludedHostIds: [], densityRefusals: [] }
    : await loadCapacityAvoidedHostIds(options);
  if (excludedHostIds.length === 0) return select(undefined);
  const preferred = await select(excludedHostIds);
  if (preferred.ok) return preferred;
  log.warn("host capacity: no other host could take the launch; trying the critical hosts too", {
    source: "hivra-host-capacity",
    failureType: "host_capacity_placement_fell_back",
    skippedHosts: excludedHostIds,
    ...(densityRefusals.length > 0 ? { densityRefusals } : {}),
  });
  return select(undefined);
}
