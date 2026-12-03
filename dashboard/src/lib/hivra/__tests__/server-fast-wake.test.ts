/** @jest-environment node */

import {
  isCanaryAdvancedWakeEnabled,
  isServerFastWakeEnabled,
  isServerSleepMemoryTrimEnabled,
} from "../server-fast-wake";

const CANARY_ENV = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
  VERCEL_GIT_COMMIT_REF: "canary",
  VERCEL_GIT_REPO_OWNER: "ashneil12",
  VERCEL_GIT_REPO_SLUG: "hivra",
};

const PROD_ENV = {
  ...CANARY_ENV,
  VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud",
  VERCEL_GIT_COMMIT_REF: "main",
};

describe("isServerFastWakeEnabled", () => {
  it("defaults standard server fast-wake flags and ingress_ticket ON on canonical Git Canary when unset", () => {
    for (const feature of ["timing", "fast_healthz", "fast_qm", "early_finish", "deferred_log", "ingress_ticket"] as const) {
      expect(isServerFastWakeEnabled(feature, CANARY_ENV)).toBe(true);
      expect(isServerFastWakeEnabled(feature, PROD_ENV)).toBe(false);
    }
    expect(isServerFastWakeEnabled("ssh_session", CANARY_ENV)).toBe(false);
  });

  it("enables ingress_ticket on Canary when HIVRA_FAST_WAKE is all or includes fast_qm, and respects kill switches", () => {
    expect(isServerFastWakeEnabled("ingress_ticket", { ...CANARY_ENV, HIVRA_FAST_WAKE: "all" })).toBe(true);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing,fast_qm" })).toBe(true);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(false);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...CANARY_ENV, HIVRA_FAST_WAKE: "off" })).toBe(false);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...CANARY_ENV, HIVRA_FAST_WAKE: "all", HIVRA_INGRESS_TICKET: "0" })).toBe(false);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...PROD_ENV, HIVRA_FAST_WAKE: "all" })).toBe(false);
    expect(isServerFastWakeEnabled("ingress_ticket", { ...PROD_ENV, HIVRA_FAST_WAKE: "ingress_ticket" })).toBe(true);
  });

  it("honors explicit HIVRA_FAST_WAKE overrides on Canary and non-Canary", () => {
    expect(isServerFastWakeEnabled("fast_qm", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(false);
    expect(isServerFastWakeEnabled("timing", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(true);
    expect(isServerFastWakeEnabled("fast_qm", { ...PROD_ENV, HIVRA_FAST_WAKE: "fast_qm" })).toBe(true);
    expect(isServerFastWakeEnabled("fast_qm", { ...CANARY_ENV, HIVRA_FAST_WAKE: "off" })).toBe(false);
  });
});

describe("isCanaryAdvancedWakeEnabled", () => {
  it("is active on canonical Git Canary when unset, all, or fast_qm is active, and off elsewhere or kill-switched", () => {
    expect(isCanaryAdvancedWakeEnabled(CANARY_ENV)).toBe(true);
    expect(isCanaryAdvancedWakeEnabled({ ...CANARY_ENV, HIVRA_FAST_WAKE: "all" })).toBe(true);
    expect(isCanaryAdvancedWakeEnabled({ ...CANARY_ENV, HIVRA_FAST_WAKE: "timing,fast_qm" })).toBe(true);
    expect(isCanaryAdvancedWakeEnabled({ ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(false);
    expect(isCanaryAdvancedWakeEnabled({ ...CANARY_ENV, HIVRA_FAST_WAKE: "off" })).toBe(false);
    expect(isCanaryAdvancedWakeEnabled({ ...CANARY_ENV, HIVRA_FAST_WAKE_ADVANCED: "0" })).toBe(false);
    expect(isCanaryAdvancedWakeEnabled(PROD_ENV)).toBe(false);
    expect(isCanaryAdvancedWakeEnabled({ ...PROD_ENV, HIVRA_FAST_WAKE: "all" })).toBe(false);
  });
});

describe("isServerSleepMemoryTrimEnabled", () => {
  it("defaults ON on canonical Git Canary when unset and OFF on non-Canary", () => {
    expect(isServerSleepMemoryTrimEnabled(CANARY_ENV)).toBe(true);
    expect(isServerSleepMemoryTrimEnabled(PROD_ENV)).toBe(false);
  });

  it("respects explicit env overrides", () => {
    expect(isServerSleepMemoryTrimEnabled({ ...CANARY_ENV, HIVRA_SLEEP_TRIM_MEMORY: "0" })).toBe(false);
    expect(isServerSleepMemoryTrimEnabled({ ...CANARY_ENV, HIVRA_SLEEP_TRIM_MEMORY: "false" })).toBe(false);
    expect(isServerSleepMemoryTrimEnabled({ ...PROD_ENV, HIVRA_SLEEP_TRIM_MEMORY: "1" })).toBe(true);
    expect(isServerSleepMemoryTrimEnabled({ ...PROD_ENV, HIVRA_SLEEP_TRIM_MEMORY: "true" })).toBe(true);
  });
});
