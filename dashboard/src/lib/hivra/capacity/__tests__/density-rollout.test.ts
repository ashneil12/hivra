import {
  isCanonicalGitCanaryEnv,
  isKvmDensityBundleActive,
  resolveKvmDensityMasterState,
} from "../density-rollout";
import { hostCapacityAlertsEnabled } from "../classify";
import { agentMemorySamplingEnabled } from "../memory-use";
import { isIdleRamReclaimEnabled } from "../../idle-ram-reclaim";
import { isReclaimAwareAdmissionEnabled } from "../density-admission";
import { memoryFloorsMode } from "../memory-floor-apply";
import { isWakeMakesRoomEnabled } from "../../sleep/wake-make-room";
import { agentActivitySamplingEnabled } from "../../agent-activity-sampler";
import { isManagedVeniceAutoRecoverEnabled } from "../../../billing/managed-venice-auto-recover";
import { readComputerExportSettings } from "../../computer-export/service";

const CANONICAL_CANARY_ENV = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
  VERCEL_GIT_COMMIT_REF: "canary",
  VERCEL_GIT_REPO_OWNER: "ashneil12",
  VERCEL_GIT_REPO_SLUG: "hivra",
};

const PROD_ENV = {
  ...CANONICAL_CANARY_ENV,
  VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud",
  VERCEL_GIT_COMMIT_REF: "main",
};

describe("density-rollout", () => {
  it("defaults every density flag OFF in empty, local, and Production envs", () => {
    for (const env of [{}, PROD_ENV]) {
      expect(isCanonicalGitCanaryEnv(env)).toBe(false);
      expect(resolveKvmDensityMasterState(env)).toBe("unset");
      expect(isKvmDensityBundleActive(env)).toBe(false);
      expect(hostCapacityAlertsEnabled(env)).toBe(false);
      expect(agentMemorySamplingEnabled(env)).toBe(false);
      expect(isIdleRamReclaimEnabled(env)).toBe(false);
      expect(isReclaimAwareAdmissionEnabled(env)).toBe(false);
      expect(memoryFloorsMode(env)).toBe("off");
    }
  });

  it("auto-enables the safe density bundle on Canonical Git Canary with memory floors in dry mode", () => {
    expect(isCanonicalGitCanaryEnv(CANONICAL_CANARY_ENV)).toBe(true);
    expect(isCanonicalGitCanaryEnv({ ...CANONICAL_CANARY_ENV, VERCEL_GIT_REPO_SLUG: "hivra-cloud" })).toBe(true);
    expect(isCanonicalGitCanaryEnv({ ...CANONICAL_CANARY_ENV, VERCEL_GIT_REPO_SLUG: "other" })).toBe(false);
    expect(resolveKvmDensityMasterState(CANONICAL_CANARY_ENV)).toBe("canary-default");
    expect(isKvmDensityBundleActive(CANONICAL_CANARY_ENV)).toBe(true);
    expect(hostCapacityAlertsEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(agentMemorySamplingEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(isIdleRamReclaimEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(isReclaimAwareAdmissionEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(memoryFloorsMode(CANONICAL_CANARY_ENV)).toBe("dry");
  });

  it("enables the full stack including memory floors on Production with a single master switch", () => {
    const env = { ...PROD_ENV, HIVRA_KVM_DENSITY_ENABLED: "1" };
    expect(resolveKvmDensityMasterState(env)).toBe("on");
    expect(hostCapacityAlertsEnabled(env)).toBe(true);
    expect(agentMemorySamplingEnabled(env)).toBe(true);
    expect(isIdleRamReclaimEnabled(env)).toBe(true);
    expect(isReclaimAwareAdmissionEnabled(env)).toBe(true);
    expect(memoryFloorsMode(env)).toBe("on");
  });

  it("acts as a single-switch kill switch even on Canonical Git Canary", () => {
    for (const offValue of ["0", "false", "off", "disabled"]) {
      const env = { ...CANONICAL_CANARY_ENV, HIVRA_KVM_DENSITY_ENABLED: offValue };
      expect(resolveKvmDensityMasterState(env)).toBe("off");
      expect(isKvmDensityBundleActive(env)).toBe(false);
      expect(hostCapacityAlertsEnabled(env)).toBe(false);
      expect(agentMemorySamplingEnabled(env)).toBe(false);
      expect(isIdleRamReclaimEnabled(env)).toBe(false);
      expect(isReclaimAwareAdmissionEnabled(env)).toBe(false);
      expect(memoryFloorsMode(env)).toBe("off");
    }
  });

  it("lets individual flags override both the master switch and Canonical Git Canary", () => {
    const canaryWithOverrides = {
      ...CANONICAL_CANARY_ENV,
      HIVRA_HOST_CAPACITY_ALERTS: "off",
      HIVRA_AGENT_MEMORY_SAMPLING: "0",
      HIVRA_IDLE_RAM_RECLAIM_ENABLED: "0",
      HIVRA_RECLAIM_AWARE_ADMISSION_ENABLED: "false",
      HIVRA_AGENT_MEMORY_FLOORS: "on",
    };
    expect(hostCapacityAlertsEnabled(canaryWithOverrides)).toBe(false);
    expect(agentMemorySamplingEnabled(canaryWithOverrides)).toBe(false);
    expect(isIdleRamReclaimEnabled(canaryWithOverrides)).toBe(false);
    expect(isReclaimAwareAdmissionEnabled(canaryWithOverrides)).toBe(false);
    expect(memoryFloorsMode(canaryWithOverrides)).toBe("on");

    const prodMasterWithSingleOff = {
      ...PROD_ENV,
      HIVRA_KVM_DENSITY_ENABLED: "1",
      HIVRA_AGENT_MEMORY_FLOORS: "dry",
      HIVRA_IDLE_RAM_RECLAIM_ENABLED: "0",
    };
    expect(hostCapacityAlertsEnabled(prodMasterWithSingleOff)).toBe(true);
    expect(agentMemorySamplingEnabled(prodMasterWithSingleOff)).toBe(true);
    expect(isIdleRamReclaimEnabled(prodMasterWithSingleOff)).toBe(false);
    expect(isReclaimAwareAdmissionEnabled(prodMasterWithSingleOff)).toBe(true);
    expect(memoryFloorsMode(prodMasterWithSingleOff)).toBe("dry");
  });

  it("wires wake-make-room, agent-activity-sampling, managed-venice auto-recover, and computer-export truthiness", () => {
    expect(isWakeMakesRoomEnabled(PROD_ENV)).toBe(false);
    expect(isWakeMakesRoomEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(isWakeMakesRoomEnabled({ ...PROD_ENV, HIVRA_KVM_DENSITY_ENABLED: "1" })).toBe(true);
    expect(isWakeMakesRoomEnabled({ ...CANONICAL_CANARY_ENV, HIVRA_WAKE_MAKES_ROOM: "0" })).toBe(false);

    expect(agentActivitySamplingEnabled(PROD_ENV)).toBe(false);
    expect(agentActivitySamplingEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(agentActivitySamplingEnabled({ ...PROD_ENV, HIVRA_KVM_DENSITY_ENABLED: "1" })).toBe(true);
    expect(agentActivitySamplingEnabled({ ...CANONICAL_CANARY_ENV, HIVRA_AGENT_ACTIVITY_SAMPLING: "0" })).toBe(false);

    expect(isManagedVeniceAutoRecoverEnabled(PROD_ENV)).toBe(false);
    expect(isManagedVeniceAutoRecoverEnabled(CANONICAL_CANARY_ENV)).toBe(true);
    expect(isManagedVeniceAutoRecoverEnabled({ ...CANONICAL_CANARY_ENV, MANAGED_VENICE_AUTO_RECOVER_ENABLED: "false" })).toBe(false);

    expect(readComputerExportSettings({ HIVRA_COMPUTER_EXPORT_ENABLED: "1" }).enabled).toBe(true);
    expect(readComputerExportSettings({ HIVRA_COMPUTER_EXPORT_ENABLED: "true" }).enabled).toBe(true);
    expect(readComputerExportSettings({ HIVRA_COMPUTER_EXPORT_ENABLED: "false" }).enabled).toBe(false);
  });
});
