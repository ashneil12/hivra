import "server-only";

import { isCanonicalGitCanaryDeployment } from "./canonical-git-canary";
import { isFastWakeEnabled, type FastWakeFeature } from "./fast-wake-flags";

type Env = Record<string, string | undefined>;

/**
 * Standard server-side wake optimizations defaulted on for canonical Git Canary
 * when HIVRA_FAST_WAKE is unset. Named-only features (ingress_ticket, ssh_session)
 * are never defaulted on here.
 */
const CANARY_DEFAULT_FAST_WAKE: ReadonlySet<FastWakeFeature> = new Set([
  "timing",
  "fast_healthz",
  "fast_qm",
  "early_finish",
  "deferred_log",
]);

export function isServerFastWakeEnabled(
  feature: FastWakeFeature,
  env: Env = process.env,
): boolean {
  const raw = env.HIVRA_FAST_WAKE;
  if (raw !== undefined && raw.trim() !== "") {
    return isFastWakeEnabled(feature, raw);
  }
  return isCanonicalGitCanaryDeployment(env) && CANARY_DEFAULT_FAST_WAKE.has(feature);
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
