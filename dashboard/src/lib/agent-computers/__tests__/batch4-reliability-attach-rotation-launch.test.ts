import { execFileSync } from "node:child_process";
import path from "node:path";
import { NextRequest } from "next/server";
import {
  WindowsByoIsoLaunchSchema,
  WindowsIsoDownloadSchema,
} from "@/lib/infrastructure/windows-byo-iso";
import {
  UNHANDLED_ROTATION_DEPENDENCIES,
  inspectRotationCoverage,
} from "@/lib/encryption-rotation-coverage";

jest.mock("@clerk/nextjs/server", () => ({
  auth: jest.fn().mockResolvedValue({ userId: "user_b4" }),
}));
jest.mock("@/lib/hivra/launch-operation-store", () => ({
  createHivraLaunchOperationService: jest.fn(() => ({
    original: jest.fn().mockResolvedValue(null),
  })),
}));
jest.mock("@/lib/hivra/launch-model-admission", () => ({
  createLaunchModelAdmissionService: jest.fn(() => ({
    original: jest.fn().mockResolvedValue(null),
  })),
}));
jest.mock("@/lib/hivra/gvisor-computer-service", () => ({
  findGvisorComputerByLaunchRequest: jest.fn(),
}));

import { GET as getLaunchReceipt } from "@/app/api/hivra/agent-launches/[requestId]/route";
import { findGvisorComputerByLaunchRequest } from "@/lib/hivra/gvisor-computer-service";

describe("Batch 4 reliability regressions (P0-11, P0-14, P0-16, P1-11)", () => {
  it("Windows BYO-ISO launch & download strict schemas reject mode and accept explicit connectionId/targetId/expectedConnectionRevision (P0-14)", () => {
    const base = {
      connectionId: "11111111-1111-4111-8111-111111111111",
      targetId: "22222222-2222-4222-8222-222222222222",
      expectedConnectionRevision: 7,
    };
    const launchPayload = {
      ...base,
      launchRequestId: "33333333-3333-4333-8333-333333333333",
      name: "win-box-1",
      isoVolume: "local:iso/Win11_24H2.iso",
      mediaEvidence: {
        sizeBytes: 6_000_000_000,
        modifiedAtSeconds: 1_730_000_000,
        fileIdentitySha256: "a".repeat(64),
      },
      mediaSource: "windows-11" as const,
      cpu: 4,
      ram: 8,
      diskGb: 64,
      rightsAttested: true as const,
      termsVersion: "windows-byo-iso-v1" as const,
    };
    expect(WindowsByoIsoLaunchSchema.safeParse(launchPayload).success).toBe(true);
    expect(WindowsByoIsoLaunchSchema.safeParse({ ...launchPayload, mode: "self-managed" }).success).toBe(false);

    const dlPayload = {
      ...base,
      source: "windows-11" as const,
      storage: "local",
      directUrl: "https://software.download.prss.microsoft.com/Win11.iso",
      rightsAttested: true as const,
      termsVersion: "windows-byo-iso-v1" as const,
    };
    expect(WindowsIsoDownloadSchema.safeParse(dlPayload).success).toBe(true);
    expect(WindowsIsoDownloadSchema.safeParse({ ...dlPayload, mode: "self-managed" }).success).toBe(false);
  });

  it("encryption rotation coverage tracks infrastructure_server_enrollments.sealed_admin_private_key (P0-16)", async () => {
    expect(UNHANDLED_ROTATION_DEPENDENCIES).toContainEqual({
      table: "infrastructure_server_enrollments",
      column: "sealed_admin_private_key",
    });
    const cov = await inspectRotationCoverage(async (dep) =>
      dep.table === "infrastructure_server_enrollments" && dep.column === "sealed_admin_private_key" ? 2 : 0,
    );
    expect(cov.blocksApply).toBe(true);
  });

  it("GET /api/hivra/agent-launches/[requestId] returns failed (409) instead of accepted for errored gVisor rows (P1-11)", async () => {
    (findGvisorComputerByLaunchRequest as jest.Mock).mockResolvedValueOnce({
      id: "44444444-4444-4444-8444-444444444444",
      status: "error",
      error: "gVisor sandbox failed during startup",
    });
    const req = new NextRequest("https://hivra.cloud/api/hivra/agent-launches/55555555-5555-4555-8555-555555555555", {
      headers: { host: "hivra.cloud" },
    });
    const res = await getLaunchReceipt(req, {
      params: Promise.resolve({ requestId: "55555555-5555-4555-8555-555555555555" }),
    });
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.code).toBe("gvisor_launch_failed");
    expect(body.launch).toEqual({ state: "failed", phase: "failed" });
  });

  it("attached-agent.py current_observation requires service_started AND gateway_reaches for native_protocol_available (P0-11)", () => {
    const pyPath = path.resolve(process.cwd(), "provisioner", "attached-agent.py");
    const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("attached_agent", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
record = {
  "operationId": "11111111-1111-4111-8111-111111111111",
  "activationId": "22222222-2222-4222-8222-222222222222",
  "installationId": "33333333-3333-4333-8333-333333333333",
  "bootId": "44444444-4444-4444-8444-444444444444",
  "serviceDefinitionSha256": "a" * 64,
}
mod.show = lambda unit, *props: {"ActiveState": "active", "MainPID": "4242"}
mod.instance_ready = lambda inst, tok: True

mod.journal_phase = lambda op: "start_requested"
mod.gateway_reaches = lambda inst: True
s1, _ = mod.current_observation(record, "b" * 64)

mod.journal_phase = lambda op: "service_started"
mod.gateway_reaches = lambda inst: False
s2, _ = mod.current_observation(record, "b" * 64)

mod.journal_phase = lambda op: "service_started"
mod.gateway_reaches = lambda inst: True
s3, _ = mod.current_observation(record, "b" * 64)

print(json.dumps([s1["state"], s2["state"], s3["state"]]))
`;
    const out = execFileSync("python3", ["-I", "-B", "-c", script, pyPath], { encoding: "utf8" }).trim();
    expect(JSON.parse(out)).toEqual([
      "process_running",
      "process_running",
      "native_protocol_available",
    ]);
  });
});
