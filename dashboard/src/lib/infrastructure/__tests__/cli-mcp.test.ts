/** @jest-environment node */

import { NextRequest } from "next/server";

const mockAuthenticateCliHubToken = jest.fn();
const mockListHermesInstancesForUser = jest.fn();
const mockListCustomServicesForUser = jest.fn();
const mockCreateCustomServiceForUser = jest.fn();
const mockUpdateCustomServiceForUser = jest.fn();
const mockDeleteCustomServiceForUser = jest.fn();
const mockListLanHostNodes = jest.fn();
const mockLaunchHivraAgentForUser = jest.fn();
const mockObserveGvisor = jest.fn();
const mockMutateGvisor = jest.fn();
const mockExecGvisor = jest.fn();
const mockFrom = jest.fn();
const mockResolveCliDeploymentDestination = jest.fn();

jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    authenticateCliHubToken: (...args: unknown[]) => mockAuthenticateCliHubToken(...args),
  };
});

jest.mock("@/lib/services/custom-services-service", () => {
  const actual = jest.requireActual("@/lib/services/custom-services-service");
  return {
    ...actual,
    listHermesInstancesForUser: (...args: unknown[]) => mockListHermesInstancesForUser(...args),
    listCustomServicesForUser: (...args: unknown[]) => mockListCustomServicesForUser(...args),
    createCustomServiceForUser: (...args: unknown[]) => mockCreateCustomServiceForUser(...args),
    updateCustomServiceForUser: (...args: unknown[]) => mockUpdateCustomServiceForUser(...args),
    deleteCustomServiceForUser: (...args: unknown[]) => mockDeleteCustomServiceForUser(...args),
  };
});

jest.mock("@/lib/infrastructure/lan-hosts", () => ({
  listLanHostNodes: (...args: unknown[]) => mockListLanHostNodes(...args),
}));

jest.mock("@/lib/infrastructure/cli-placement", () => ({
  resolveCliDeploymentDestination: (...args: unknown[]) => mockResolveCliDeploymentDestination(...args),
}));

jest.mock("@/lib/hivra/launch-agent", () => ({
  launchHivraAgentForUser: (...args: unknown[]) => mockLaunchHivraAgentForUser(...args),
}));

jest.mock("@/lib/hivra/gvisor-computer-service", () => {
  class MockGvisorComputerError extends Error {
    code: string;
    constructor(code: string, message: string) {
      super(message);
      this.code = code;
    }
  }
  return {
    GvisorComputerError: MockGvisorComputerError,
    observeGvisorComputer: (...args: unknown[]) => mockObserveGvisor(...args),
    mutateGvisorComputer: (...args: unknown[]) => mockMutateGvisor(...args),
    executeGvisorComputerCommand: (...args: unknown[]) => mockExecGvisor(...args),
  };
});

jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

import { handleCliMcpRequest } from "../cli-mcp";
import { DELETE as mcpDelete, GET as mcpGet, POST as mcpPost } from "@/app/api/cli/mcp/route";

const FAKE_CLI_TOKEN = "hvu_" + "a".repeat(64);
const FAKE_SVC_TOKEN = "hsvc_" + "a".repeat(64);

function makeQueryChain(result: unknown) {
  const chain: Record<string, jest.Mock> = {};
  for (const m of ["select", "eq", "neq", "order"]) {
    chain[m] = jest.fn(() => chain);
  }
  chain.limit = jest.fn().mockResolvedValue(result);
  return chain;
}

describe("cli-mcp handler & /api/cli/mcp route", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListLanHostNodes.mockResolvedValue([]);
    mockFrom.mockReturnValue(makeQueryChain({ data: [], error: null }));
  });

  it("handles initialize, ping, notifications, and scope-filtered tools/list", async () => {
    const readOnlyCtx = {
      resolved: {
        userId: "user_1",
        authMethod: "cli_token" as const,
        scopes: ["computers:read"],
        tokenId: "tok_1",
      },
      hubUrl: "https://hivra.cloud",
    };

    const init = await handleCliMcpRequest(
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } },
      readOnlyCtx,
    );
    expect(init?.result).toMatchObject({
      protocolVersion: "2025-03-26",
      serverInfo: { name: "hivra" },
    });

    const notif = await handleCliMcpRequest(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      readOnlyCtx,
    );
    expect(notif).toBeNull();

    const ping = await handleCliMcpRequest({ jsonrpc: "2.0", id: 2, method: "ping" }, readOnlyCtx);
    expect(ping).toEqual({ jsonrpc: "2.0", id: 2, result: {} });

    const list = await handleCliMcpRequest(
      { jsonrpc: "2.0", id: 3, method: "tools/list" },
      readOnlyCtx,
    );
    const toolNames = ((list?.result as { tools: { name: string }[] }).tools).map((t) => t.name);
    expect(toolNames).toContain("hivra_whoami");
    expect(toolNames).toContain("hivra_list_instances");
    expect(toolNames).toContain("hivra_list_custom_services");
    expect(toolNames).not.toContain("hivra_create_custom_service");
    expect(toolNames).not.toContain("hivra_delete_custom_service");
    expect(toolNames).not.toContain("hivra_exec_on_computer");
  });

  it("executes whoami, instance listing, and custom service CRUD while enforcing scopes", async () => {
    const manageCtx = {
      resolved: {
        userId: "user_1",
        authMethod: "cli_token" as const,
        scopes: ["computers:read", "computers:manage", "computers:exec"],
        tokenId: "tok_1",
      },
      hubUrl: "https://hivra.cloud",
    };

    mockListHermesInstancesForUser.mockResolvedValue({
      ok: true,
      data: {
        instances: [
          {
            id: "00000000-0000-4000-8000-000000000001",
            name: "Pro Hermes",
            status: "running",
            lifecycleState: "running",
            provider: "openrouter",
            backend: "gateway",
            gatewayUrl: "https://pro.hermesos.cloud",
            cpuLimit: 4,
            ramLimit: 8192,
            customServicesCount: 1,
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-04T00:00:00.000Z",
          },
        ],
        eligibleForCustomServices: true,
        tier: "pro",
      },
    });

    const whoami = await handleCliMcpRequest(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "hivra_whoami", arguments: {} } },
      manageCtx,
    );
    const whoamiPayload = JSON.parse(
      ((whoami?.result as { content: { text: string }[] }).content[0]).text,
    );
    expect(whoamiPayload.connected).toBe(true);
    expect(whoamiPayload.counts.hermesInstances).toBe(1);

    mockListCustomServicesForUser.mockResolvedValueOnce({
      ok: true,
      data: {
        eligible: true,
        services: [{ id: "svc-1", slug: "tasks", name: "Task Sync", port: 8100 }],
      },
    });
    const listed = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: {
          name: "hivra_list_custom_services",
          arguments: { instance: "Pro Hermes", probe: true },
        },
      },
      manageCtx,
    );
    expect(mockListCustomServicesForUser).toHaveBeenCalledWith("user_1", "Pro Hermes", {
      probe: true,
      allowNameLookup: true,
    });
    expect((listed?.result as { isError?: boolean }).isError).toBeUndefined();

    mockCreateCustomServiceForUser.mockResolvedValueOnce({
      ok: true,
      data: {
        service: { id: "svc-2", slug: "tasks", name: "Task Sync", port: 8100 },
        authToken: FAKE_SVC_TOKEN,
        endpointUrl: "https://pro.hermesos.cloud/services/tasks",
        supervisorUpgraded: false,
        starterScaffolded: "created",
      },
    });
    const created = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "hivra_create_custom_service",
          arguments: {
            instance: "Pro Hermes",
            name: "Task Sync",
            slug: "tasks",
            port: 8100,
            startCommand: "python3 server.py",
            scaffoldStarter: "python-sqlite",
          },
        },
      },
      manageCtx,
    );
    const createdPayload = JSON.parse(
      ((created?.result as { content: { text: string }[] }).content[0]).text,
    );
    expect(createdPayload.authToken).toBe(FAKE_SVC_TOKEN);

    mockUpdateCustomServiceForUser.mockResolvedValueOnce({
      ok: true,
      data: { restarted: true, service: { id: "svc-2", slug: "tasks" } },
    });
    const updated = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: {
          name: "hivra_update_custom_service",
          arguments: { instance: "Pro Hermes", service: "tasks", restart: true },
        },
      },
      manageCtx,
    );
    expect(mockUpdateCustomServiceForUser).toHaveBeenCalledWith(
      "user_1",
      "Pro Hermes",
      "tasks",
      { restart: true },
      { allowNameLookup: true, canExecuteCommands: true },
    );
    expect((updated?.result as { isError?: boolean }).isError).toBeUndefined();

    mockDeleteCustomServiceForUser.mockResolvedValueOnce({
      ok: true,
      data: { deletedId: "svc-2", deletedSlug: "tasks" },
    });
    const deleted = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 14,
        method: "tools/call",
        params: {
          name: "hivra_delete_custom_service",
          arguments: { instance: "Pro Hermes", service: "tasks" },
        },
      },
      manageCtx,
    );
    expect((deleted?.result as { isError?: boolean }).isError).toBeUndefined();

    // Missing scope returns isError: true
    const denied = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 15,
        method: "tools/call",
        params: {
          name: "hivra_exec_on_computer",
          arguments: { computer: "box-1", command: "ls" },
        },
      },
      manageCtx,
    );
    expect((denied?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("enforces bearer-only auth, rejects cookies, rejects GET/DELETE, and returns 202 for notifications on /api/cli/mcp", async () => {
    const getRes = await mcpGet();
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toBe("POST");

    const delRes = await mcpDelete();
    expect(delRes.status).toBe(405);

    const noTokenRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(noTokenRes.status).toBe(401);
    expect(noTokenRes.headers.get("cache-control")).toBe("no-store");

    const cookieRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
          cookie: "__session=browser-cookie",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(cookieRes.status).toBe(403);

    mockAuthenticateCliHubToken.mockResolvedValue({
      userId: "user_1",
      tokenId: "tok_1",
      scopes: ["computers:read"],
    });

    const notifRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      }),
    );
    expect(notifRes.status).toBe(202);
    expect(notifRes.headers.get("cache-control")).toBe("no-store");

    const pingRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }),
      }),
    );
    expect(pingRes.status).toBe(200);
    expect(pingRes.headers.get("cache-control")).toBe("no-store");
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: 9, result: {} });

    // Accepts application/json; charset=utf-8 (sent by standard MCP HTTP clients)
    const charsetRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "ping" }),
      }),
    );
    expect(charsetRes.status).toBe(200);

    // Rejects non-JSON content types with 415
    const textPlainRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "text/plain",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "ping" }),
      }),
    );
    expect(textPlainRes.status).toBe(415);

    // Invalid tools/call params returns JSON-RPC -32602
    const invalidParamsRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 12, method: "tools/call", params: { arguments: [] } }),
      }),
    );
    expect(invalidParamsRes.status).toBe(200);
    expect((await invalidParamsRes.json()).error?.code).toBe(-32602);

    // JSON-RPC 2.0 batching: parallel read-only batch returns array of responses
    const batchRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 21, method: "ping" },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 22, method: "tools/list" },
        ]),
      }),
    );
    expect(batchRes.status).toBe(200);
    const batchBody = await batchRes.json();
    expect(Array.isArray(batchBody)).toBe(true);
    expect(batchBody).toHaveLength(2);
    expect(batchBody[0].id).toBe(21);
    expect(batchBody[1].id).toBe(22);

    // Notification-only batch returns 202
    const notifBatchRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify([{ jsonrpc: "2.0", method: "notifications/initialized" }]),
      }),
    );
    expect(notifBatchRes.status).toBe(202);

    // Empty batch returns -32600
    const emptyBatchRes = await mcpPost(
      new NextRequest("https://hivra.cloud/api/cli/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${FAKE_CLI_TOKEN}`,
        },
        body: JSON.stringify([]),
      }),
    );
    expect(emptyBatchRes.status).toBe(200);
    expect((await emptyBatchRes.json()).error?.code).toBe(-32600);
  });

  it("resolves self-managed targetId placement via resolveCliDeploymentDestination on hivra_launch_computer", async () => {
    const targetId = "00000000-0000-4000-8000-000000000010";
    const connectionId = "00000000-0000-4000-8000-000000000020";
    mockResolveCliDeploymentDestination.mockResolvedValueOnce({
      ok: true,
      deployment: {
        mode: "self-managed",
        connectionId,
        targetId,
        expectedConnectionRevision: 3,
      },
    });
    mockLaunchHivraAgentForUser.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: { id: "agent-1" } }), { status: 201 }),
    );
    const res = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 30,
        method: "tools/call",
        params: {
          name: "hivra_launch_computer",
          arguments: { name: "runner-1", targetId },
        },
      },
      {
        resolved: {
          userId: "user_1",
          authMethod: "cli_token",
          scopes: ["computers:launch"],
          tokenId: "tok_1",
        },
        hubUrl: "https://hivra.cloud",
      },
    );
    expect((res?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(mockLaunchHivraAgentForUser).toHaveBeenCalledWith(
      "user_1",
      expect.objectContaining({
        deployment: {
          mode: "self-managed",
          connectionId,
          targetId,
          expectedConnectionRevision: 3,
        },
      }),
    );
  });

  it("blocks computers:manage-only MCP tokens from setting custom service startCommand without computers:exec", async () => {
    mockCreateCustomServiceForUser.mockClear();
    mockUpdateCustomServiceForUser.mockClear();

    const manageOnlyCtx = {
      resolved: {
        userId: "user_1",
        authMethod: "cli_token" as const,
        scopes: ["computers:manage"],
        tokenId: "tok_manage",
      },
      hubUrl: "https://hivra.cloud",
    };

    const createDenied = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 60,
        method: "tools/call",
        params: {
          name: "hivra_create_custom_service",
          arguments: {
            instance: "Pro Hermes",
            name: "Probe",
            slug: "probe",
            port: 8100,
            startCommand: "python3 server.py",
          },
        },
      },
      manageOnlyCtx,
    );
    expect((createDenied?.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse(((createDenied?.result as { content: { text: string }[] }).content[0]).text),
    ).toMatchObject({
      code: "insufficient_scope",
      error: expect.stringMatching(/computers:exec/),
    });
    expect(mockCreateCustomServiceForUser).not.toHaveBeenCalled();

    const updateDenied = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: {
          name: "hivra_update_custom_service",
          arguments: {
            instance: "Pro Hermes",
            service: "probe",
            startCommand: "python3 server.py",
          },
        },
      },
      manageOnlyCtx,
    );
    expect((updateDenied?.result as { isError?: boolean }).isError).toBe(true);
    expect(
      JSON.parse(((updateDenied?.result as { content: { text: string }[] }).content[0]).text),
    ).toMatchObject({
      code: "insufficient_scope",
    });
    expect(mockUpdateCustomServiceForUser).not.toHaveBeenCalled();

    mockCreateCustomServiceForUser.mockResolvedValueOnce({
      ok: true,
      data: {
        service: { id: "svc-exec", slug: "probe", name: "Probe", port: 8100 },
        authToken: "hsvc_" + "d".repeat(64),
        endpointUrl: "https://pro.hermesos.cloud/services/probe",
        supervisorUpgraded: false,
        starterScaffolded: "none",
      },
    });
    const execAllowed = await handleCliMcpRequest(
      {
        jsonrpc: "2.0",
        id: 62,
        method: "tools/call",
        params: {
          name: "hivra_create_custom_service",
          arguments: {
            instance: "Pro Hermes",
            name: "Probe",
            slug: "probe",
            port: 8100,
            startCommand: "python3 server.py",
          },
        },
      },
      {
        resolved: {
          userId: "user_1",
          authMethod: "cli_token",
          scopes: ["computers:manage", "computers:exec"],
          tokenId: "tok_exec",
        },
        hubUrl: "https://hivra.cloud",
      },
    );
    expect((execAllowed?.result as { isError?: boolean }).isError).toBeUndefined();
    expect(mockCreateCustomServiceForUser).toHaveBeenCalledWith(
      "user_1",
      "Pro Hermes",
      expect.objectContaining({ startCommand: "python3 server.py" }),
      { allowNameLookup: true, canExecuteCommands: true },
    );
  });
});
