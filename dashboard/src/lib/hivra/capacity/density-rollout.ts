/**
 * Single-switch rollout and Canonical Git Canary defaults for the Proxmox KVM
 * density stack.
 *
 * Pure module (no `server-only` import) so pure capacity/reclaim modules and
 * their unit tests can import it directly.
 *
 * Precedence (highest to lowest):
 *  1. Individual flag env var (e.g. `HIVRA_IDLE_RAM_RECLAIM_ENABLED=0`)
 *  2. Master switch `HIVRA_KVM_DENSITY_ENABLED` (`1`/`true`/`on` enables the
 *     whole bundle; `0`/`false`/`off` disables the whole bundle even on Canary)
 *  3. Canonical Git Canary deployment (`canary.hermesos.cloud` built from
 *     `ashneil12/hivra` `canary` branch) enables telemetry, reclaim, and
 *     reclaim-aware admission automatically with memory floors in `dry` mode
 *  4. Default OFF everywhere else (including Production `hivra.cloud`)
 */

export type EnvLike = Record<string, string | undefined>;

export const KVM_DENSITY_ENABLED_ENV = "HIVRA_KVM_DENSITY_ENABLED";

export type KvmDensityMasterState = "on" | "off" | "canary-default" | "unset";

/**
 * Pure mirror of `isCanonicalGitCanaryDeployment` using only Vercel's
 * server-injected Git deployment metadata.
 */
export function isCanonicalGitCanaryEnv(env: EnvLike = process.env): boolean {
  return (
    env.VERCEL === "1" &&
    env.VERCEL_ENV === "production" &&
    env.VERCEL_PROJECT_PRODUCTION_URL === "canary.hermesos.cloud" &&
    env.VERCEL_GIT_COMMIT_REF === "canary" &&
    env.VERCEL_GIT_REPO_OWNER === "ashneil12" &&
    (env.VERCEL_GIT_REPO_SLUG === "hivra-cloud" || env.VERCEL_GIT_REPO_SLUG === "hivra")
  );
}

export function resolveKvmDensityMasterState(env: EnvLike = process.env): KvmDensityMasterState {
  const raw = env[KVM_DENSITY_ENABLED_ENV]?.trim().toLowerCase();
  if (raw) {
    if (raw === "1" || raw === "true" || raw === "on") return "on";
    return "off";
  }
  return isCanonicalGitCanaryEnv(env) ? "canary-default" : "unset";
}

export function isKvmDensityBundleActive(env: EnvLike = process.env): boolean {
  const state = resolveKvmDensityMasterState(env);
  return state === "on" || state === "canary-default";
}
