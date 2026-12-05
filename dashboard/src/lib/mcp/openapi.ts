import { HUB_MCP_TOOLS, type HubMcpToolDefinition } from "./hub-tools";
import { stripTrailingSlashesLinear } from "@/lib/infrastructure/provider-http-client";

export interface BuildOpenApiOptions {
  serverUrl: string;
  version?: string;
  tools?: readonly HubMcpToolDefinition[];
}

function toolToRestPath(tool: HubMcpToolDefinition): { method: "get" | "post"; path: string; tag: string } {
  const slug = tool.name.replace(/^hivra_/, "").replaceAll("_", "-");
  const tag = slug.includes("host")
    ? "Hosts"
    : slug.includes("computer")
      ? "Computers"
      : slug.includes("fleet")
        ? "Fleet"
        : "Hub";
  return {
    method: tool.readOnlyHint ? "get" : "post",
    path: `/api/v1/tools/${slug}`,
    tag,
  };
}

export function buildHubOpenApiDocument(options: BuildOpenApiOptions): Record<string, unknown> {
  const baseUrl = stripTrailingSlashesLinear(options.serverUrl.trim()) || "http://localhost:3000";
  const tools = options.tools ?? HUB_MCP_TOOLS;
  const paths: Record<string, Record<string, unknown>> = {};

  for (const tool of tools) {
    const { method, path, tag } = toolToRestPath(tool);
    const props = tool.inputSchema.properties ?? {};
    const required = new Set(tool.inputSchema.required ?? []);
    const operation: Record<string, unknown> = {
      operationId: tool.name,
      summary: tool.description,
      description: tool.description,
      tags: [tag],
      security: [{ bearerAuth: [tool.requiredScope] }],
      "x-tool": tool.name,
      "x-scope": tool.requiredScope,
      "x-destructive": !tool.readOnlyHint,
      responses: {
        "200": {
          description: "Tool execution result",
          content: {
            "application/json": {
              schema: { type: "object", additionalProperties: true },
            },
          },
        },
        "401": { description: "Missing or invalid bearer credential" },
        "403": { description: "Insufficient scope for this operation" },
      },
    };

    if (method === "get") {
      const parameters = Object.entries(props).map(([name, schema]) => ({
        name,
        in: "query",
        required: required.has(name),
        schema,
      }));
      if (parameters.length > 0) {
        operation.parameters = parameters;
      }
    } else {
      operation.requestBody = {
        required: required.size > 0,
        content: {
          "application/json": {
            schema: tool.inputSchema,
          },
        },
      };
    }

    paths[path] = { [method]: operation };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "Hivra Control-Plane API",
      version: options.version ?? "1.0.0",
      description: "Auto-generated from the canonical Hivra Hub tool registry (shared with /api/mcp/hub).",
    },
    servers: [{ url: baseUrl }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          bearerFormat: "OAuth 2.1 or Hivra CLI Personal Key",
        },
      },
    },
    paths,
  };
}
