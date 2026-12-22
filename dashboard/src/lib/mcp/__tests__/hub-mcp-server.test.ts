import { getExtensionRegistry, resetExtensionRegistry } from "@/lib/extensions/registry";
import { handleHubMcpPayload, type HubMcpAuditRecord } from "../hub-mcp-server";

describe("remote Control-Plane Hub MCP server", () => {
  afterEach(() => {
    resetExtensionRegistry();
  });

  it("enforces scopes, scrubs secrets in audit logs, and honors extension toolGuards", async () => {
    const audits: HubMcpAuditRecord[] = [];
    const readOnlyUser = {
      userId: "user-1",
      authMethod: "cli_token" as const,
      scopes: ["hosts:read", "computers:read"],
      tokenId: "tok-1",
    };

    const listRes = (await handleHubMcpPayload(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      { user: readOnlyUser, executeTool: async () => ({}) },
    )) as { result: { tools: Array<{ name: string }> } };
    expect(listRes.result.tools.map((t) => t.name)).toContain("hivra_list_hosts");
    expect(listRes.result.tools.map((t) => t.name)).not.toContain("hivra_exec_on_host");

    // Denied write/exec call on read-only token
    const denied = (await handleHubMcpPayload(
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "hivra_exec_on_host", arguments: { host: "h1", command: "id" } },
      },
      {
        user: readOnlyUser,
        executeTool: async () => ({ ok: true }),
        onAudit: (r) => {
          audits.push(r);
        },
      },
    )) as { result: { isError: boolean } };
    expect(denied.result.isError).toBe(true);
    expect(audits[0]?.allowed).toBe(false);

    // Full-scope token + secret redaction + extension toolGuard
    const secretVal = ["super", "secret", "value", "98765"].join("-");
    const execUser = {
      userId: "user-1",
      authMethod: "cli_token" as const,
      scopes: ["hosts:read", "computers:exec", "fleet:read"],
      tokenId: "tok-2",
    };
    const okRes = (await handleHubMcpPayload(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "hivra_list_fleet_secrets", arguments: {} },
      },
      {
        user: execUser,
        executeTool: async () => ({ ok: true, apiKey: secretVal }),
        onAudit: (r) => {
          audits.push(r);
        },
      },
    )) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(okRes.result.isError).toBe(false);
    expect(okRes.result.content[0].text).not.toContain(secretVal);

    // Missing required argument returns JSON-RPC -32602
    const invalidParams = (await handleHubMcpPayload(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: { name: "hivra_exec_on_host", arguments: { host: "h1" } },
      },
      { user: execUser, executeTool: async () => ({ ok: true }) },
    )) as { error: { code: number; message: string } };
    expect(invalidParams.error.code).toBe(-32602);

    getExtensionRegistry().registerMcpToolGuard((tool) =>
      tool === "hivra_list_hosts" ? "Disabled by extension policy." : null,
    );
    const guarded = (await handleHubMcpPayload(
      { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "hivra_list_hosts", arguments: {} } },
      { user: execUser, executeTool: async () => ({ hosts: [] }) },
    )) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(guarded.result.isError).toBe(true);
    expect(guarded.result.content[0].text).toContain("Disabled by extension policy.");
  });

  it("denies hivra_exec_on_host on POST /api/mcp/hub for a hosts:write-only token without computers:exec", async () => {
    const queueCommand = jest.fn();
    jest.resetModules();
    jest.doMock("@/lib/infrastructure/cli-auth", () => {
      const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
      return {
        ...actual,
        extractCliHubToken: jest.fn(() => "hvu_write_only"),
        authenticateCliHubToken: jest.fn().mockResolvedValue({
          userId: "user-1",
          tokenId: "tok-write",
          scopes: ["hosts:read", "hosts:write", "fleet:write"],
        }),
      };
    });
    jest.doMock("@/lib/infrastructure/lan-hosts", () => ({
      listLanHostNodes: jest.fn().mockResolvedValue([]),
      queueLanHostCommand: queueCommand,
    }));
    jest.doMock("@/lib/supabase", () => ({
      supabaseAdmin: {},
    }));

    try {
      const { NextRequest } = await import("next/server");
      const { POST } = await import("@/app/api/mcp/hub/route");
      const req = new NextRequest("https://hivra.cloud/api/mcp/hub", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer hvu_write_only",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 99,
          method: "tools/call",
          params: { name: "hivra_exec_on_host", arguments: { host: "h1", command: "id" } },
        }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const json = (await res.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(json.result.isError).toBe(true);
      expect(json.result.content[0].text).toContain("computers:exec");
      expect(queueCommand).not.toHaveBeenCalled();
    } finally {
      jest.dontMock("@/lib/infrastructure/cli-auth");
      jest.dontMock("@/lib/infrastructure/lan-hosts");
      jest.dontMock("@/lib/supabase");
      jest.resetModules();
    }
  });

  it("enforces strict computers:exec inside /api/mcp/hub executeTool even if outer requiredScope is bypassed", async () => {
    const listLanHostNodes = jest.fn().mockResolvedValue([]);
    const queueCommand = jest.fn();
    let scopes: string[] = ["hosts:read", "hosts:write", "fleet:write"];
    let userId = "user-inner-1";

    jest.resetModules();
    jest.doMock("@/lib/infrastructure/cli-auth", () => {
      const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
      return {
        ...actual,
        extractCliHubToken: jest.fn(() => "hvu_inner_test"),
        authenticateCliHubToken: jest.fn(async () => ({
          userId,
          tokenId: "tok-inner",
          scopes,
        })),
      };
    });
    jest.doMock("@/lib/mcp/hub-mcp-server", () => {
      const actual = jest.requireActual("@/lib/mcp/hub-mcp-server");
      return {
        ...actual,
        handleHubMcpPayload: jest.fn(async (_payload, ctx) => {
          try {
            const result = await ctx.executeTool(
              { name: "hivra_exec_on_host" },
              { host: "h1", command: "id" },
            );
            return { jsonrpc: "2.0", id: 1, result: { isError: false, content: [{ type: "text", text: JSON.stringify(result) }] } };
          } catch (err) {
            return {
              jsonrpc: "2.0",
              id: 1,
              result: { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] },
            };
          }
        }),
      };
    });
    jest.doMock("@/lib/infrastructure/lan-hosts", () => ({
      listLanHostNodes,
      queueLanHostCommand: queueCommand,
    }));
    jest.doMock("@/lib/supabase", () => ({
      supabaseAdmin: {},
    }));

    try {
      const { NextRequest } = await import("next/server");
      const { POST } = await import("@/app/api/mcp/hub/route");

      const deniedRes = await POST(
        new NextRequest("https://hivra.cloud/api/mcp/hub", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer hvu_inner_test" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call" }),
        }),
      );
      expect(deniedRes.status).toBe(200);
      const deniedJson = (await deniedRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(deniedJson.result.isError).toBe(true);
      expect(deniedJson.result.content[0].text).toContain("Missing required scope: computers:exec");
      expect(listLanHostNodes).not.toHaveBeenCalled();
      expect(queueCommand).not.toHaveBeenCalled();

      userId = "user-inner-2";
      scopes = ["computers:exec"];
      const allowedRes = await POST(
        new NextRequest("https://hivra.cloud/api/mcp/hub", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer hvu_inner_test" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call" }),
        }),
      );
      expect(allowedRes.status).toBe(200);
      const allowedJson = (await allowedRes.json()) as { result: { isError: boolean; content: Array<{ text: string }> } };
      expect(allowedJson.result.isError).toBe(true);
      expect(allowedJson.result.content[0].text).toContain("Host not found: h1");
      expect(listLanHostNodes).toHaveBeenCalledWith("user-inner-2");
      expect(queueCommand).not.toHaveBeenCalled();
    } finally {
      jest.dontMock("@/lib/infrastructure/cli-auth");
      jest.dontMock("@/lib/mcp/hub-mcp-server");
      jest.dontMock("@/lib/infrastructure/lan-hosts");
      jest.dontMock("@/lib/supabase");
      jest.resetModules();
    }
  });
});
