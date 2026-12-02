/** @jest-environment node */

import { isServerFastWakeEnabled, isServerSleepMemoryTrimEnabled } from "../server-fast-wake";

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
  it("defaults standard server fast-wake flags ON on canonical Git Canary when HIVRA_FAST_WAKE is unset", () => {
    for (const feature of ["timing", "fast_healthz", "fast_qm", "early_finish", "deferred_log"] as const) {
      expect(isServerFastWakeEnabled(feature, CANARY_ENV)).toBe(true);
      expect(isServerFastWakeEnabled(feature, PROD_ENV)).toBe(false);
    }
    // Named-only opt-ins stay off unless explicitly listed.
    expect(isServerFastWakeEnabled("ingress_ticket", CANARY_ENV)).toBe(false);
    expect(isServerFastWakeEnabled("ssh_session", CANARY_ENV)).toBe(false);
  });

  it("honors explicit HIVRA_FAST_WAKE overrides on Canary and non-Canary", () => {
    expect(isServerFastWakeEnabled("fast_qm", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(false);
    expect(isServerFastWakeEnabled("timing", { ...CANARY_ENV, HIVRA_FAST_WAKE: "timing" })).toBe(true);
    expect(isServerFastWakeEnabled("fast_qm", { ...PROD_ENV, HIVRA_FAST_WAKE: "fast_qm" })).toBe(true);
    expect(isServerFastWakeEnabled("fast_qm", { ...CANARY_ENV, HIVRA_FAST_WAKE: "off" })).toBe(false);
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
