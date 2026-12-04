import { evaluateFlagHealth } from "../flag-health";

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

describe("evaluateFlagHealth", () => {
  it("reports clean default-off state on an empty env with no anomalies", () => {
    const report = evaluateFlagHealth({});
    expect(report.environment).toBe("other");
    expect(report.groups.densityAndCapacity).toMatchObject({
      masterState: "unset",
      hostCapacityAlerts: false,
      agentMemorySampling: false,
      idleRamReclaim: false,
      reclaimAwareAdmission: false,
      memoryFloorsMode: "off",
      wakeMakesRoom: false,
      agentActivitySampling: false,
    });
    expect(report.groups.billingAndVenice.managedVeniceAutoRecover).toBe(false);
    expect(report.anomalies).toEqual([]);
    expect(report.retiredEnvVarsPresent).toEqual([]);
  });

  it("reports Canary defaults accurately on Canonical Git Canary", () => {
    const report = evaluateFlagHealth(CANONICAL_CANARY_ENV);
    expect(report.environment).toBe("canary");
    expect(report.groups.densityAndCapacity).toMatchObject({
      masterState: "canary-default",
      hostCapacityAlerts: true,
      agentMemorySampling: true,
      idleRamReclaim: true,
      reclaimAwareAdmission: true,
      memoryFloorsMode: "dry",
      wakeMakesRoom: true,
      agentActivitySampling: true,
    });
    expect(report.groups.billingAndVenice.managedVeniceAutoRecover).toBe(true);
  });

  it("reports zero split-brain anomalies on Canary when channel/telegram/fast wake modes are active", () => {
    const report = evaluateFlagHealth({
      ...CANONICAL_CANARY_ENV,
      HIVRA_SLEEP_MODE: "canary",
      NEXT_PUBLIC_HIVRA_AGENT_SLEEP: "1",
      HIVRA_CHANNEL_WAKE: "canary",
      HIVRA_TELEGRAM_WAKE: "canary",
      NEXT_PUBLIC_HIVRA_TELEGRAM_WAKE: "1",
      HIVRA_FAST_WAKE: "all",
    });
    expect(report.groups.sleepAndWake).toMatchObject({
      channelWakeServer: true,
      channelWakeUi: true,
      telegramWakeServer: true,
      telegramWakeUi: true,
      fastWakeServer: true,
      fastWakeUi: true,
    });
    expect(report.anomalies).toEqual([]);
  });

  it("does not treat non-mode truthy strings as active for channel or telegram wake", () => {
    const report = evaluateFlagHealth({
      ...PROD_ENV,
      HIVRA_SLEEP_MODE: "on",
      NEXT_PUBLIC_HIVRA_AGENT_SLEEP: "1",
      HIVRA_CHANNEL_WAKE: "1",
      HIVRA_TELEGRAM_WAKE: "true",
    });
    expect(report.groups.sleepAndWake.channelWakeServer).toBe(false);
    expect(report.groups.sleepAndWake.telegramWakeServer).toBe(false);
  });

  it("detects client/server split-brain mismatches, legacy idle-park fuse, and dead env vars without leaking values", () => {
    const secretSentinel = "super-secret-value-never-leak";
    const report = evaluateFlagHealth({
      ...PROD_ENV,
      HIVRA_SLEEP_MODE: "on",
      NEXT_PUBLIC_HIVRA_AGENT_SLEEP: "1",
      HIVRA_CHANNEL_WAKE: "on",
      HIVRA_FAST_WAKE: "early_wake",
      HIVRA_COMPUTER_EXPORT_ENABLED: "true",
      HIVRA_IDLE_PARK_ENABLED: "true",
      HIVRA_WORKSPACE_SHELL_ENABLED: secretSentinel,
      HIVRA_PROD_ENABLED: "true",
    });

    expect(report.environment).toBe("production");
    const codes = report.anomalies.map((a) => a.code);
    expect(codes).toContain("channel_wake_ui_mismatch");
    expect(codes).toContain("fast_wake_ui_mismatch");
    expect(codes).toContain("computer_export_ui_mismatch");
    expect(codes).toContain("idle_park_hardcoded_fuse");
    expect(codes).toContain("dead_env_vars_present");
    expect(report.retiredEnvVarsPresent).toEqual([
      "HIVRA_PROD_ENABLED",
      "HIVRA_WORKSPACE_SHELL_ENABLED",
    ]);
    expect(JSON.stringify(report)).not.toContain(secretSentinel);
  });

  it("treats unset HIVRA_FAST_WAKE on Canary as enabled to match server-fast-wake defaults", () => {
    const report = evaluateFlagHealth({
      VERCEL: "1",
      VERCEL_ENV: "production",
      VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
      VERCEL_GIT_COMMIT_REF: "canary",
      VERCEL_GIT_REPO_OWNER: "ashneil12",
      VERCEL_GIT_REPO_SLUG: "hivra",
      HIVRA_SLEEP_MODE: "canary",
      NEXT_PUBLIC_HIVRA_AGENT_SLEEP: "1",
    });
    expect(report.groups.sleepAndWake.fastWakeServer).toBe(true);
    expect(report.groups.sleepAndWake.fastWakeUi).toBe(true);
    expect(report.anomalies.map((a) => a.code)).not.toContain("fast_wake_ui_mismatch");
  });
});
