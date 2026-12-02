/** @jest-environment node */

import { ProvisionerDirectorySchema } from "../contracts";

describe("ProvisionerDirectorySchema security", () => {
  it("accepts valid absolute directories with optional trailing slash", () => {
    expect(ProvisionerDirectorySchema.safeParse("/opt/hivra/provisioner").success).toBe(true);
    expect(ProvisionerDirectorySchema.safeParse("/opt/hivra/provisioner/").success).toBe(true);
    expect(ProvisionerDirectorySchema.safeParse("/var/lib/hivra_1.2-rc").success).toBe(true);
  });

  it("rejects relative paths, whitespace, empty segments, and parent traversal", () => {
    expect(ProvisionerDirectorySchema.safeParse("opt/hivra").success).toBe(false);
    expect(ProvisionerDirectorySchema.safeParse("/opt/hivra dir").success).toBe(false);
    expect(ProvisionerDirectorySchema.safeParse("/opt//hivra").success).toBe(false);
    expect(ProvisionerDirectorySchema.safeParse("/opt/../etc").success).toBe(false);
    expect(ProvisionerDirectorySchema.safeParse("/opt/./hivra").success).toBe(false);
  });

  it("rejects adversarial non-matching inputs in linear time without ReDoS backtracking", () => {
    const adversarial = "/" + "a".repeat(64) + "!";
    const start = performance.now();
    const result = ProvisionerDirectorySchema.safeParse(adversarial);
    const elapsedMs = performance.now() - start;

    expect(result.success).toBe(false);
    expect(elapsedMs).toBeLessThan(50);
  });
});
