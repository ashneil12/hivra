/**
 * Tests for src/lib/hetzner/client.ts — mapHetznerStatus
 *
 * Pure function, no network calls, no env vars required.
 */
import { mapHetznerStatus } from "@/lib/hetzner/client";

describe("mapHetznerStatus", () => {
  it.each([
    ["maps 'running' → 'running'", "running", "running"],
    ["maps 'off' → 'stopped'", "off", "stopped"],
    ["maps 'initializing' → 'provisioning'", "initializing", "provisioning"],
    ["maps 'starting' → 'provisioning'", "starting", "provisioning"],
    ["maps 'rebuilding' → 'redeploying'", "rebuilding", "redeploying"],
    ["maps 'stopping' → 'stopped' (transient stop state)", "stopping", "stopped"],
    ["maps 'deleting' → 'error'", "deleting", "error"],
    ["maps 'migrating' → 'redeploying'", "migrating", "redeploying"],
    ["maps 'unknown' → 'error'", "unknown", "error"],
  ] as const)("%s", (_label, input, expected) => {
    expect(mapHetznerStatus(input)).toBe(expected);
  });
});
