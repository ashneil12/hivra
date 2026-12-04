import { parseSleepMode } from "./agent-sleep-policy";
import { isCanonicalGitCanaryDeployment } from "./canonical-git-canary";

export const CANARY_DISK_IDLE_SECONDS = 12 * 60;
/** Time a paid Canary full-policy computer stays in fast RAM nap before moving to disk. */
export const CANARY_PAID_HIBERNATE_AFTER_NAP_SECONDS = 45 * 60;

export function canaryIdleHibernateEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const mode = parseSleepMode(env.HIVRA_SLEEP_MODE);
  return isCanonicalGitCanaryDeployment(env) && env.NEXT_PUBLIC_HIVRA_AGENT_SLEEP === "1"
    && (mode === "on" || mode === "canary");
}

/**
 * Default sleep policy for new paid managed KVMs on canonical Git Canary.
 * Uses two-tier `full` (fast RAM nap -> disk hibernate) by default; set
 * HIVRA_CANARY_DISK_ONLY_SLEEP=1 to revert new launches to disk-only `t3`.
 */
export function canaryDefaultPaidSleepPolicy(
  env: Record<string, string | undefined> = process.env,
): "full" | "t3" {
  return env.HIVRA_CANARY_DISK_ONLY_SLEEP?.trim() === "1" ? "t3" : "full";
}
