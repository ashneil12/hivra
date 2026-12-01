import { findBannedClaims } from "../copy-rules";
import {
  PERMISSIONS_DEFAULTS,
  evaluatePermissionsRisk,
  formatPermissionsSummary,
  type PermissionsInput,
} from "../permissions-check";

describe("permissions-check", () => {
  it("flags high blast radius when bypass runs on a daily laptop with credentials", () => {
    const result = evaluatePermissionsRisk(PERMISSIONS_DEFAULTS);
    expect(result.level).toBe("high");
    expect(result.findings.map((f) => f.id)).toContain("laptop-bypass");
    expect(JSON.parse(result.starterConfig)).toHaveProperty("permissions.deny");
    expect(result.cta.href).toBe("/sign-up?agentType=claude-code");
    expect(findBannedClaims(result.verdict)).toEqual([]);
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  it("outputs a Codex sandbox command when Codex is selected", () => {
    const input: PermissionsInput = {
      agent: "codex",
      mode: "limited",
      host: "separate-vm",
      repoTrust: "own-only",
      creds: [],
    };
    const result = evaluatePermissionsRisk(input);
    expect(result.level).toBe("lower");
    expect(result.starterConfig).toContain("codex exec --sandbox workspace-write");
    expect(result.cta.tone).toBe("soft");
    expect(result.cta.href).toBeUndefined();
    expect(findBannedClaims(result.cta.body)).toEqual([]);
  });

  it("warns about dev container credential exposure when bypass is on", () => {
    const input: PermissionsInput = {
      agent: "claude-code",
      mode: "skip-permissions",
      host: "container",
      repoTrust: "untrusted",
      creds: ["cloud"],
    };
    const result = evaluatePermissionsRisk(input);
    expect(result.level).toBe("high");
    expect(result.findings.map((f) => f.id)).toEqual(
      expect.arrayContaining(["untrusted-prompt-injection", "cloud-creds", "container-exfil"]),
    );
    const summary = formatPermissionsSummary(input, result, "https://hivra.cloud/tools/claude-code-permissions-check");
    expect(summary).toContain("High blast radius");
  });
});
