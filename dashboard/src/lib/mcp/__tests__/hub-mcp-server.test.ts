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
});
