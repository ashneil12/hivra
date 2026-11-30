const mockAfter = jest.fn();

jest.mock("next/server", () => ({
  ...jest.requireActual("next/server"),
  after: (...args: unknown[]) => mockAfter(...args),
}));
jest.mock("@/lib/logger", () => require("@/test-utils").createLoggerMock());

import {
  AUTO_ENROLL_FLAG_ENV,
  autoEnrollHostIngress,
  autoEnrollIneligibleReason,
  isAutoHostIngressOnLaunchEnabled,
  scheduleAutoHostIngressEnrollment,
} from "../auto-enroll";
import type { IngressRunResult } from "../enable";
import type { AgentIngressRow } from "../store";

const AGENT_ID = "00000000-0000-4000-8000-00000000aa01";
const SECRET = "s".repeat(48);

const CANARY_ENV: Record<string, string | undefined> = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "canary.hermesos.cloud",
  VERCEL_GIT_COMMIT_REF: "canary",
  VERCEL_GIT_REPO_OWNER: "ashneil12",
  VERCEL_GIT_REPO_SLUG: "hivra",
  HIVRA_HOST_INGRESS: "canary",
  HIVRA_INGRESS_SECRET: SECRET,
};

const PROD_ENV: Record<string, string | undefined> = {
  VERCEL: "1",
  VERCEL_ENV: "production",
  VERCEL_PROJECT_PRODUCTION_URL: "hivra.cloud",
  VERCEL_GIT_COMMIT_REF: "main",
  VERCEL_GIT_REPO_OWNER: "ashneil12",
  VERCEL_GIT_REPO_SLUG: "hivra",
  HIVRA_HOST_INGRESS: "on",
  HIVRA_INGRESS_SECRET: SECRET,
};

const ELIGIBLE_AGENT: Record<string, unknown> = {
  id: AGENT_ID,
  status: "running",
  desired_state: "running",
  operation_id: null,
  sleep_state: "awake",
  deployment_mode: "hivra-managed",
  deployment_target_id: null,
  computer_substrate: "proxmox-kvm",
  seat_funding: "paid",
  cf_tunnel_id: "11111111-1111-4111-8111-111111111111",
  cf_hostname: "agent-1.hermesos.cloud",
  ip: "10.253.0.42",
};

function ingressRow(overrides: Partial<AgentIngressRow> = {}): AgentIngressRow {
  return {
    agent_id: AGENT_ID,
    vmid: 9310,
    host_id: "pve-test-1",
    mode: "guest",
    phase: "none",
    metrics_port: null,
    generation: 0,
    last_error: null,
    lease_id: null,
    lease_expires_at: null,
    updated_at: null,
    ...overrides,
  };
}

describe("isAutoHostIngressOnLaunchEnabled", () => {
  it("defaults to false on production, local dev, and preview deployments", () => {
    expect(isAutoHostIngressOnLaunchEnabled(PROD_ENV)).toBe(false);
    expect(isAutoHostIngressOnLaunchEnabled({})).toBe(false);
    expect(isAutoHostIngressOnLaunchEnabled({ ...CANARY_ENV, VERCEL_ENV: "preview" })).toBe(false);
  });

  it("defaults to true on canonical Git Canary when unset", () => {
    expect(isAutoHostIngressOnLaunchEnabled(CANARY_ENV)).toBe(true);
  });

  it("respects explicit opt-in on prod and explicit kill switch on Canary", () => {
    expect(isAutoHostIngressOnLaunchEnabled({ ...PROD_ENV, [AUTO_ENROLL_FLAG_ENV]: "true" })).toBe(true);
    expect(isAutoHostIngressOnLaunchEnabled({ ...PROD_ENV, [AUTO_ENROLL_FLAG_ENV]: "1" })).toBe(true);
    expect(isAutoHostIngressOnLaunchEnabled({ ...CANARY_ENV, [AUTO_ENROLL_FLAG_ENV]: "false" })).toBe(false);
    expect(isAutoHostIngressOnLaunchEnabled({ ...CANARY_ENV, [AUTO_ENROLL_FLAG_ENV]: "0" })).toBe(false);
    expect(isAutoHostIngressOnLaunchEnabled({ ...CANARY_ENV, [AUTO_ENROLL_FLAG_ENV]: "off" })).toBe(false);
  });
});

describe("autoEnrollIneligibleReason", () => {
  it("accepts a newly ready paid managed Proxmox KVM", () => {
    expect(autoEnrollIneligibleReason(ELIGIBLE_AGENT)).toBeNull();
  });

  it.each([
    ["non-managed", { deployment_mode: "self-managed" }, "not_managed"],
    ["custom target", { deployment_target_id: "target-1" }, "custom_deployment_target"],
    ["gVisor substrate", { computer_substrate: "gvisor" }, "unsupported_substrate"],
    ["provider VM substrate", { computer_substrate: "provider-vm" }, "unsupported_substrate"],
    ["holder seat", { seat_funding: "holder" }, "not_paid_seat"],
    ["stopped agent", { status: "stopped" }, "agent_not_running"],
    ["deleting agent", { desired_state: "deleted" }, "agent_not_running"],
    ["busy agent", { operation_id: "op-1" }, "agent_busy"],
    ["hibernated agent", { sleep_state: "hibernated" }, "agent_asleep"],
    ["missing tunnel", { cf_tunnel_id: null }, "no_named_tunnel"],
    ["non-private IP", { ip: "198.51.100.10" }, "guest_ip_unknown"],
  ])("rejects %s", (_name, patch, expected) => {
    expect(autoEnrollIneligibleReason({ ...ELIGIBLE_AGENT, ...patch })).toBe(expected);
  });
});

describe("autoEnrollHostIngress", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("enrols an eligible paid managed Canary KVM into host ingress", async () => {
    const readIngressRow = jest.fn().mockResolvedValue(null);
    const enable = jest.fn<Promise<IngressRunResult>, [string]>().mockResolvedValue({
      ok: true,
      agentId: AGENT_ID,
      mode: "host",
      phase: "cutover",
      steps: [],
    });

    const result = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: { env: CANARY_ENV, readIngressRow, enable, timeoutMs: 5_000 },
    });

    expect(result).toMatchObject({
      status: "enrolled",
      agentId: AGENT_ID,
      mode: "host",
      phase: "cutover",
    });
    expect(readIngressRow).toHaveBeenCalledWith(AGENT_ID);
    expect(enable).toHaveBeenCalledWith(AGENT_ID);
  });

  it("skips without touching DB or host when flag is off on prod", async () => {
    const readIngressRow = jest.fn();
    const enable = jest.fn();

    const result = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: { env: PROD_ENV, readIngressRow, enable },
    });

    expect(result).toMatchObject({ status: "skipped", reason: "flag_disabled" });
    expect(readIngressRow).not.toHaveBeenCalled();
    expect(enable).not.toHaveBeenCalled();
  });

  it("skips when already enrolled in host mode, lease held, or previously rolled back", async () => {
    const enable = jest.fn();

    const already = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => ingressRow({ mode: "host", phase: "cutover" }),
        enable,
      },
    });
    expect(already).toMatchObject({ status: "already_enrolled", mode: "host", phase: "cutover" });

    const leased = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => ingressRow({
          lease_id: "lease-1",
          lease_expires_at: new Date(Date.now() + 60_000).toISOString(),
        }),
        enable,
      },
    });
    expect(leased).toMatchObject({ status: "skipped", reason: "lease_held" });

    const rolledBack = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => ingressRow({ mode: "guest", phase: "rolled_back" }),
        enable,
      },
    });
    expect(rolledBack).toMatchObject({ status: "skipped", reason: "previously_rolled_back" });
    expect(enable).not.toHaveBeenCalled();
  });

  it("fails open to guest ingress on enable refusal, thrown error, or DB read error", async () => {
    const refused = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => null,
        enable: async () => ({
          ok: false,
          agentId: AGENT_ID,
          mode: "guest",
          phase: "failed",
          reason: "preflight_failed",
          steps: [],
        }),
      },
    });
    expect(refused).toMatchObject({
      status: "failed",
      reason: "preflight_failed",
      mode: "guest",
      phase: "failed",
    });

    const threw = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => null,
        enable: async () => {
          throw new Error("boom");
        },
      },
    });
    expect(threw).toMatchObject({ status: "failed", reason: "enable_threw", mode: "guest" });

    const readFailed = await autoEnrollHostIngress(ELIGIBLE_AGENT, {
      deps: {
        env: CANARY_ENV,
        readIngressRow: async () => {
          throw new Error("db_down");
        },
        enable: jest.fn(),
      },
    });
    expect(readFailed).toMatchObject({ status: "failed", reason: "ingress_row_unreadable", mode: "guest" });
  });

  it("enforces bounded timeout and falls back cleanly to guest ingress", async () => {
    jest.useFakeTimers();
    try {
      const pending = autoEnrollHostIngress(ELIGIBLE_AGENT, {
        deps: {
          env: CANARY_ENV,
          readIngressRow: async () => null,
          enable: () => new Promise<IngressRunResult>(() => undefined),
          timeoutMs: 250,
        },
      });
      await jest.advanceTimersByTimeAsync(250);
      await expect(pending).resolves.toMatchObject({
        status: "timed_out",
        reason: "timeout",
        mode: "guest",
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("scheduleAutoHostIngressEnrollment", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("returns false without scheduling when disabled or ineligible", () => {
    const schedule = jest.fn();
    expect(scheduleAutoHostIngressEnrollment(ELIGIBLE_AGENT, { env: PROD_ENV, schedule })).toBe(false);
    expect(scheduleAutoHostIngressEnrollment({ ...ELIGIBLE_AGENT, seat_funding: "holder" }, { env: CANARY_ENV, schedule })).toBe(false);
    expect(schedule).not.toHaveBeenCalled();
  });

  it("queues non-blocking background enrollment when enabled and eligible", async () => {
    const enable = jest.fn<Promise<IngressRunResult>, [string]>().mockResolvedValue({
      ok: true,
      agentId: AGENT_ID,
      mode: "host",
      phase: "cutover",
      steps: [],
    });
    let queued: (() => Promise<unknown>) | undefined;
    const ok = scheduleAutoHostIngressEnrollment(ELIGIBLE_AGENT, {
      env: CANARY_ENV,
      schedule: (task) => {
        queued = task;
      },
      deps: { readIngressRow: async () => null, enable },
    });
    expect(ok).toBe(true);
    expect(queued).toBeDefined();
    await queued!();
    expect(enable).toHaveBeenCalledWith(AGENT_ID);
  });

  it("returns false and never throws when next/server after() is unavailable", () => {
    mockAfter.mockImplementationOnce(() => {
      throw new Error("after() called outside request scope");
    });
    expect(scheduleAutoHostIngressEnrollment(ELIGIBLE_AGENT, { env: CANARY_ENV })).toBe(false);
  });
});
