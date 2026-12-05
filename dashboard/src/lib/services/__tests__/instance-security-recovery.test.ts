/** @jest-environment node */

jest.mock("@/lib/hetzner/ssh", () => ({
  sshExec: jest.fn(),
}));

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: jest.fn(() => ({
      update: jest.fn(() => ({
        eq: jest.fn().mockResolvedValue({ error: null }),
      })),
    })),
  },
}));

jest.mock("@/lib/crypto", () => ({
  decryptApiKey: jest.fn((v: string) => v),
  encryptApiKey: jest.fn((v: string) => `enc:${v}`),
}));

jest.mock("@/lib/logger", () => ({ log: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }));

import { sshExec } from "@/lib/hetzner/ssh";
import { log } from "@/lib/logger";
import {
  buildApiServerKeyRecoveryScript,
  parseApiServerKeyRecoveryOutput,
  recoverAndPersistApiServerKeyFromManagedHost,
} from "../instance-security";

const mockSshExec = sshExec as jest.Mock;
const mockLogWarn = log.warn as jest.Mock;

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);
const KEY_C = "c".repeat(64);

describe("recoverAndPersistApiServerKeyFromManagedHost (single-SSH fused recovery)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("recovers from a fallback container, discovered sidecar, or Caddyfile in a single SSH round-trip", async () => {
    mockSshExec.mockResolvedValueOnce({
      ok: true,
      stdout: [
        "some benign motd banner line",
        `HIVRA_KEY_CANDIDATE\tcaddyfile\tcaddyfile\t${KEY_C}`,
      ].join("\n"),
      stderr: "",
    });

    const result = await recoverAndPersistApiServerKeyFromManagedHost({
      id: "inst-123",
      gateway_url: "https://agent.example.com",
      ipv4_address: "203.0.113.10",
    });

    expect(result).toEqual({ apiServerKey: KEY_C, instanceIpv4: "203.0.113.10" });
    expect(mockSshExec).toHaveBeenCalledTimes(1);
    const script = mockSshExec.mock.calls[0][1] as string;
    expect(script).toContain("agent-inst-123-dashboard-sidecar");
    expect(script).toContain("agent-inst-123-web");
    expect(script).toContain("com.docker.compose.service=dashboard-sidecar");
    expect(script).toContain("/opt/hermes/instances/inst-123/Caddyfile");
  });

  it("preserves strict priority order (container_env > discovered_dashboard_sidecar > caddyfile)", async () => {
    mockSshExec.mockResolvedValueOnce({
      ok: true,
      stdout: [
        `HIVRA_KEY_CANDIDATE\tcontainer_env\tagent-inst-123-web\t${KEY_A}`,
        `HIVRA_KEY_CANDIDATE\tdiscovered_dashboard_sidecar\tsidecar-1\t${KEY_B}`,
        `HIVRA_KEY_CANDIDATE\tcaddyfile\tcaddyfile\t${KEY_C}`,
      ].join("\n"),
      stderr: "",
    });

    const result = await recoverAndPersistApiServerKeyFromManagedHost({
      id: "inst-123",
      gateway_url: "https://agent.example.com",
      ipv4_address: "203.0.113.10",
    });

    expect(result).toEqual({ apiServerKey: KEY_A, instanceIpv4: "203.0.113.10" });
    expect(mockSshExec).toHaveBeenCalledTimes(1);
  });

  it("skips a rejected bearer, logs warning, and falls through to the next candidate in the same SSH response", async () => {
    mockSshExec.mockResolvedValueOnce({
      ok: true,
      stdout: [
        `HIVRA_KEY_CANDIDATE\tcontainer_env\tagent-inst-123-dashboard-sidecar\t${KEY_A}`,
        `HIVRA_KEY_CANDIDATE\tdiscovered_dashboard_sidecar\tagent-inst-123-alt\t${KEY_B}`,
      ].join("\n"),
      stderr: "",
    });

    const result = await recoverAndPersistApiServerKeyFromManagedHost(
      { id: "inst-123", gateway_url: "https://agent.example.com", ipv4_address: "203.0.113.10" },
      { ignoreApiServerKey: KEY_A },
    );

    expect(result).toEqual({ apiServerKey: KEY_B, instanceIpv4: "203.0.113.10" });
    expect(mockSshExec).toHaveBeenCalledTimes(1);
    expect(mockLogWarn).toHaveBeenCalledWith(
      "recovered API server key candidate matched rejected bearer; continuing recovery",
      expect.objectContaining({
        instanceId: "inst-123",
        recoverySource: "container_env",
        containerName: "agent-inst-123-dashboard-sidecar",
        failureType: "recovered_bearer_matched_rejected_token",
      }),
    );
  });

  it("refuses unroutable private guest IPs without a pinned proxmoxHostConfig (0 SSH calls)", async () => {
    const result = await recoverAndPersistApiServerKeyFromManagedHost({
      id: "inst-123",
      gateway_url: "https://agent.example.com",
      ipv4_address: "10.250.20.50",
    });

    expect(result).toBeNull();
    expect(mockSshExec).not.toHaveBeenCalled();
  });

  it("omits Caddyfile probing when includeCaddyfile is false or instanceId is unsafe", () => {
    const script = buildApiServerKeyRecoveryScript("bad/id", ["agent-bad/id"], true);
    expect(script).not.toContain("/opt/hermes/instances/");
    expect(parseApiServerKeyRecoveryOutput("")).toEqual([]);
  });
});
