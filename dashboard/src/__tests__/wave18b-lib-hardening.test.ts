/**
 * @jest-environment node
 */
import { trimChar, trimCharEnd } from "@/lib/string-utils";
import { formatInfrastructureBytes } from "@/lib/infrastructure/formatters";
import {
  parseProxmoxProvisionOutput,
  parseProxmoxInfrastructureDiscoveryOutput,
} from "@/lib/services/proxmox/output-parsers";
import { parseTailscaleStatusJson } from "@/lib/services/tailscale-private-access";

describe("Wave 18b lib hardening", () => {
  test("formatInfrastructureBytes handles fractional bytes < 1 without negative unit index", () => {
    expect(formatInfrastructureBytes(0.5)).toBe("1 B");
    expect(formatInfrastructureBytes(0)).toBe("0 B");
    expect(formatInfrastructureBytes(-5)).toBe("Unknown");
    expect(formatInfrastructureBytes(1536)).toBe("1.5 KB");
  });

  test("Proxmox output parsers handle malformed or null JSON cleanly", () => {
    expect(() => parseProxmoxProvisionOutput("HERMES_PROXMOX_RESULT {not-json}")).toThrow(
      "Proxmox provisioning returned invalid VM metadata.",
    );
    expect(() => parseProxmoxProvisionOutput('HERMES_PROXMOX_RESULT {"vmid":null}')).toThrow(
      "Proxmox provisioning returned invalid VM metadata.",
    );
    expect(parseProxmoxInfrastructureDiscoveryOutput("HERMES_PROXMOX_DISCOVERY {bad}")).toBeNull();
    expect(parseProxmoxInfrastructureDiscoveryOutput("HERMES_PROXMOX_DISCOVERY null")).toBeNull();
  });

  test("parseTailscaleStatusJson rejects malformed or non-object JSON cleanly", () => {
    expect(() => parseTailscaleStatusJson("{broken")).toThrow("Invalid Tailscale status JSON.");
    expect(() => parseTailscaleStatusJson("null")).toThrow("Invalid Tailscale status JSON.");
    expect(() => parseTailscaleStatusJson("[]")).toThrow("Invalid Tailscale status JSON.");
  });

  test("trimChar and trimCharEnd operate in linear time without trailing regex backtracking", () => {
    const longZeros = "1" + "0".repeat(50_000);
    expect(trimCharEnd(longZeros, "0")).toBe("1");
    expect(trimChar("___hello_world___", "_")).toBe("hello_world");
    expect(trimChar("...", ".")).toBe("");
  });
});
