import "server-only";

import { isCanonicalGitCanaryDeployment } from "./canonical-git-canary";
import { isFastWakeEnabled, type FastWakeFeature } from "./fast-wake-flags";

type Env = Record<string, string | undefined>;

/**
 * Standard server-side wake optimizations defaulted on for canonical Git Canary
 * when HIVRA_FAST_WAKE is unset.
 */
const CANARY_DEFAULT_FAST_WAKE: ReadonlySet<FastWakeFeature> = new Set([
  "timing",
  "fast_healthz",
  "fast_qm",
  "early_finish",
  "deferred_log",
]);

function isExplicitOff(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase() ?? "";
  return value === "0" || value === "false" || value === "off" || value === "none";
}

/**
 * True on canonical Git Canary when HIVRA_FAST_WAKE is unset, set to "all", or
 * enables fast_qm (the standard fast-wake bundle). Explicit "off"/"none" or
 * narrow subsets like "timing" keep Canary-bundle features off.
 */
function isCanaryFastWakeBundleActive(env: Env): boolean {
  if (!isCanonicalGitCanaryDeployment(env)) return false;
  const raw = env.HIVRA_FAST_WAKE?.trim() ?? "";
  if (raw === "") return true;
  if (isExplicitOff(raw)) return false;
  return raw.toLowerCase() === "all" || isFastWakeEnabled("fast_qm", raw);
}

export function isServerFastWakeEnabled(
  feature: FastWakeFeature,
  env: Env = process.env,
): boolean {
  const raw = env.HIVRA_FAST_WAKE;
  if (feature === "ingress_ticket") {
    if (isExplicitOff(env.HIVRA_INGRESS_TICKET)) return false;
    if (raw !== undefined && raw.trim() !== "" && isFastWakeEnabled("ingress_ticket", raw)) {
      return true;
    }
    return isCanaryFastWakeBundleActive(env);
  }
  if (raw !== undefined && raw.trim() !== "") {
    return isFastWakeEnabled(feature, raw);
  }
  return isCanonicalGitCanaryDeployment(env) && CANARY_DEFAULT_FAST_WAKE.has(feature);
}

/**
 * Advanced Canary wake optimizations (single-pass Python fast admission,
 * single-SSH inline slot admission when no channels are armed, async onboot).
 * Kill-switched via HIVRA_FAST_WAKE_ADVANCED=0 or HIVRA_FAST_WAKE=off.
 */
export function isCanaryAdvancedWakeEnabled(env: Env = process.env): boolean {
  if (isExplicitOff(env.HIVRA_FAST_WAKE_ADVANCED)) return false;
  return isCanaryFastWakeBundleActive(env);
}

/**
 * Whether a computer drops clean Linux page cache right before hibernating so
 * less vmstate is written to disk and restored on wake. Explicit
 * HIVRA_SLEEP_TRIM_MEMORY always wins; on canonical Git Canary, defaults on
 * when unset.
 */
export function isServerSleepMemoryTrimEnabled(env: Env = process.env): boolean {
  const raw = env.HIVRA_SLEEP_TRIM_MEMORY?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "off") return false;
  return isCanonicalGitCanaryDeployment(env);
}
