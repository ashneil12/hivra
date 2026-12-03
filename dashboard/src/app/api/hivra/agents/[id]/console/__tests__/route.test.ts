jest.mock("@clerk/nextjs/server", () => ({ auth: jest.fn() }));
jest.mock("@/app/api/infrastructure/connections/request-security", () => ({
  isSameOriginMutationRequest: jest.fn(() => true),
}));
jest.mock("@/lib/authenticated-rate-limit", () => ({
  enforceAuthenticatedRouteRateLimit: jest.fn(() => null),
}));
jest.mock("@/lib/services/proxmox-instance-service", () => ({
  ...jest.requireActual("@/lib/services/proxmox-instance-service"),
  runProxmoxHostScript: jest.fn(),
}));
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: { from: jest.fn() },
}));
jest.mock("@/lib/logger", () => ({
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

import { auth } from "@clerk/nextjs/server";
import type { NextRequest } from "next/server";
import { log } from "@/lib/logger";
import { runProxmoxHostScript } from "@/lib/services/proxmox-instance-service";
import { supabaseAdmin } from "@/lib/supabase";
import { POST } from "../route";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const USER_ID = "user_console_fixture";
const CONFIG = JSON.stringify({
  omarchy: {
    host: "node-b",
    node: "node-b",
    vmid: 2099,
    ip: "10.240.20.99",
    claim: "019d13b0-4f19-7f55-9a22-83e72232d8c1",
  },
});

const ENV_BEFORE = { ...process.env };

function mockAgentRow() {
  const maybeSingle = jest.fn().mockResolvedValue({
    data: {
      id: AGENT_ID,
      user_id: USER_ID,
      status: "running",
      desired_state: "running",
      type: "linux-desktop",
      computer_profile: "omarchy",
      proxmox_host: "node-b",
      vmid: 2099,
      ip: "10.240.20.99",
    },
    error: null,
  });
  const eq = jest.fn().mockReturnThis();
  const select = jest.fn().mockReturnValue({ eq, maybeSingle });
  (supabaseAdmin!.from as jest.Mock).mockReturnValue({ select, eq, maybeSingle });
}

function makeRequest(): NextRequest {
  return {
    headers: new Headers({ host: "hivra.cloud", origin: "https://hivra.cloud" }),
    nextUrl: new URL(`https://hivra.cloud/api/hivra/agents/${AGENT_ID}/console`),
  } as unknown as NextRequest;
}

describe("POST /api/hivra/agents/[id]/console", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...ENV_BEFORE,
      HIVRA_MANAGED_PROVISIONER_CHANNEL: "default",
      HIVRA_PREPARED_COMPUTERS_JSON: CONFIG,
      PROXMOX_HOST_NODE_B_SSH_HOST: "198.51.100.11",
      PROXMOX_HOST_NODE_B_SSH_USER: "root",
    };
    delete process.env.HIVRA_PREPARED_CONSOLE_ORIGIN;
    delete process.env.HIVRA_CANARY_CONSOLE_ORIGIN;
    delete process.env.PROXMOX_SSH_PRIVATE_KEY_B64;
    (auth as unknown as jest.Mock).mockResolvedValue({ userId: USER_ID });
    mockAgentRow();
  });

  afterAll(() => {
    process.env = ENV_BEFORE;
  });

  it("refuses before running Proxmox SSH or spawning websockify when console origin is unconfigured", async () => {
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: AGENT_ID }) });
    expect(res.status).toBe(503);
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      "prepared console gateway origin is not configured",
      expect.any(Error),
      expect.objectContaining({ failureType: "prepared_console_origin_unconfigured", agentId: AGENT_ID }),
    );
  });

  it("accepts https://console.hivra.cloud and issues a wss handoff", async () => {
    process.env.HIVRA_PREPARED_CONSOLE_ORIGIN = "https://console.hivra.cloud";
    (runProxmoxHostScript as jest.Mock).mockResolvedValueOnce({
      ok: true,
      stdout: JSON.stringify({ port: "5901", ticket: "PVEVNC:ticket-value-long-enough-12345", password: "pw" }),
      stderr: "",
    });
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: AGENT_ID }) });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.data.websocketUrl).toMatch(/^wss:\/\/console\.hivra\.cloud\/console\/2099\?token=[a-f0-9]{64}$/);
    expect(runProxmoxHostScript).toHaveBeenCalledTimes(1);
  });

  it("returns 503 and logs error instead of silent 409 when Proxmox target env has ambient key mismatch", async () => {
    process.env.HIVRA_PREPARED_CONSOLE_ORIGIN = "https://console.hivra.cloud";
    process.env.PROXMOX_SSH_PRIVATE_KEY_B64 = "YW1iaWVudA==";
    const res = await POST(makeRequest(), { params: Promise.resolve({ id: AGENT_ID }) });
    expect(res.status).toBe(503);
    expect(runProxmoxHostScript).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      "prepared console target environment is misconfigured",
      expect.any(Error),
      expect.objectContaining({ failureType: "prepared_console_target_env_error", agentId: AGENT_ID }),
    );
  });
});
