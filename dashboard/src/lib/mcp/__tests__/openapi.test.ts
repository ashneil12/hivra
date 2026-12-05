import { HUB_MCP_TOOLS } from "../hub-tools";
import { buildHubOpenApiDocument } from "../openapi";

describe("buildHubOpenApiDocument", () => {
  it("generates an OpenAPI 3.1.0 document containing every Hub MCP tool with scopes and schemas", () => {
    const doc = buildHubOpenApiDocument({ serverUrl: "https://panel.example.com/" }) as {
      openapi: string;
      servers: Array<{ url: string }>;
      paths: Record<string, Record<string, Record<string, unknown>>>;
    };

    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers[0].url).toBe("https://panel.example.com");

    const allOpIds = Object.values(doc.paths).flatMap((methods) =>
      Object.values(methods).map((op) => op.operationId),
    );
    expect(allOpIds).toHaveLength(HUB_MCP_TOOLS.length);
    for (const tool of HUB_MCP_TOOLS) {
      expect(allOpIds).toContain(tool.name);
    }

    const execOp = doc.paths["/api/v1/tools/exec-on-host"]?.post;
    expect(execOp).toBeDefined();
    expect(execOp?.["x-destructive"]).toBe(true);
    expect(execOp?.["x-scope"]).toBe("computers:exec");
    expect(execOp?.requestBody).toBeDefined();

    const listOp = doc.paths["/api/v1/tools/list-hosts"]?.get;
    expect(listOp).toBeDefined();
    expect(listOp?.["x-destructive"]).toBe(false);
    expect(doc.paths["/api/v1/tools/fleet-placement"]?.get).toBeDefined();
    expect(doc.paths["/api/v1/tools/host-readme"]?.get).toBeDefined();
    expect(doc.paths["/api/v1/tools/list-command-approvals"]?.get).toBeDefined();
    expect(doc.paths["/api/v1/tools/host-security-scan"]?.post).toBeDefined();
  });
});
