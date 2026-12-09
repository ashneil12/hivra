import "server-only";

import { createHash } from "node:crypto";
import { getExtensionRegistry } from "@/lib/extensions/registry";
import { hasCliScope, type ResolvedHubUser } from "@/lib/infrastructure/cli-auth";
import { SecretRedactor } from "@/lib/support-bundle/redactor";
import { findHubMcpTool, HUB_MCP_TOOLS, type HubMcpToolDefinition } from "./hub-tools";

export const HUB_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export interface HubMcpAuditRecord {
  actorUserId: string;
  tokenId: string | null;
  tool: string;
  allowed: boolean;
  reason?: string;
  payloadSha256: string;
  redactedArgs: Record<string, unknown>;
  durationMs: number;
}

export interface HubMcpExecutionContext {
  user: ResolvedHubUser;
  executeTool: (tool: HubMcpToolDefinition, args: Record<string, unknown>) => Promise<unknown>;
  onAudit?: (record: HubMcpAuditRecord) => Promise<void> | void;
}

const redactor = new SecretRedactor();

function jsonRpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function visibleToolsForUser(user: ResolvedHubUser) {
  return HUB_MCP_TOOLS.filter((tool) => hasCliScope(user, tool.requiredScope)).map((tool) => ({
    name: tool.name,
    description: tool.description,
    annotations: {
      readOnlyHint: tool.readOnlyHint,
      destructiveHint: !tool.readOnlyHint,
      idempotentHint: tool.readOnlyHint,
      openWorldHint: false,
    },
    inputSchema: tool.inputSchema,
  }));
}

async function handleSingleMessage(
  msg: unknown,
  context: HubMcpExecutionContext,
): Promise<Record<string, unknown> | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
    return jsonRpcError(null, -32600, "Invalid JSON-RPC request.");
  }
  const record = msg as Record<string, unknown>;
  if (record.jsonrpc !== "2.0" || typeof record.method !== "string") {
    return "result" in record || "error" in record
      ? null
      : jsonRpcError(record.id ?? null, -32600, "Invalid JSON-RPC request.");
  }
  if (!("id" in record)) return null;

  const id = record.id;
  const params = (record.params && typeof record.params === "object" ? record.params : {}) as Record<string, unknown>;

  switch (record.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (HUB_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : HUB_MCP_PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "hivra-hub", title: "Hivra Hub", version: "1.0.0" },
        instructions:
          "Manage your Hivra computers, paired home hosts, and Fleet OS over Streamable HTTP. Confirm destructive actions with the user before calling mutating tools.",
      });
    }
    case "ping":
      return jsonRpcResult(id, {});
    case "tools/list":
      return jsonRpcResult(id, { tools: visibleToolsForUser(context.user) });
    case "resources/list":
      return jsonRpcResult(id, { resources: [] });
    case "prompts/list":
      return jsonRpcResult(id, { prompts: [] });
    case "tools/call": {
      const started = Date.now();
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;
      const tool = findHubMcpTool(name);
      const redactedArgs = redactor.redactValue(args);
      const payloadSha256 = createHash("sha256").update(JSON.stringify(args), "utf8").digest("hex");

      const emitAudit = async (allowed: boolean, reason?: string) => {
        if (!context.onAudit) return;
        await context.onAudit({
          actorUserId: context.user.userId,
          tokenId: context.user.tokenId ?? null,
          tool: name,
          allowed,
          ...(reason ? { reason } : {}),
          payloadSha256,
          redactedArgs,
          durationMs: Date.now() - started,
        });
      };

      if (!tool) {
        await emitAudit(false, "unknown_tool");
        return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
      }
      if (!hasCliScope(context.user, tool.requiredScope)) {
        const msgText = `Insufficient scope: '${tool.name}' requires '${tool.requiredScope}'. Reconnect with higher permissions.`;
        await emitAudit(false, "insufficient_scope");
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: msgText }) }],
          isError: true,
        });
      }

      const missingFields = (tool.inputSchema.required ?? []).filter((field) => {
        const val = args[field];
        return val === undefined || val === null || (typeof val === "string" && val.trim() === "");
      });
      if (missingFields.length > 0) {
        await emitAudit(false, "invalid_arguments");
        return jsonRpcError(id, -32602, `Missing required argument(s): ${missingFields.join(", ")}`);
      }

      const guardRefusal = getExtensionRegistry().evaluateMcpToolGuards(tool.name, {
        userId: context.user.userId,
        tokenId: context.user.tokenId,
        scopes: context.user.scopes ?? [],
      });
      if (guardRefusal) {
        await emitAudit(false, "extension_guard_refused");
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: guardRefusal }) }],
          isError: true,
        });
      }

      try {
        const output = await context.executeTool(tool, args);
        await emitAudit(true);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(redactor.redactValue(output), null, 2) }],
          isError: false,
        });
      } catch (err) {
        const rawErrMsg = err instanceof Error ? err.message : "Tool execution failed.";
        const errMsg = String(redactor.redactValue(rawErrMsg));
        await emitAudit(false, errMsg);
        return jsonRpcResult(id, {
          content: [{ type: "text", text: JSON.stringify({ error: errMsg }) }],
          isError: true,
        });
      }
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${record.method}`);
  }
}

export async function handleHubMcpPayload(
  payload: unknown,
  context: HubMcpExecutionContext,
): Promise<Record<string, unknown> | Record<string, unknown>[] | null> {
  if (Array.isArray(payload) && payload.length > 25) {
    return jsonRpcError(null, -32600, "JSON-RPC batch size exceeds maximum of 25 requests");
  }
  if (Array.isArray(payload) && payload.length > 0) {
    const responses = (
      await Promise.all(payload.map((entry) => handleSingleMessage(entry, context)))
    ).filter((r): r is Record<string, unknown> => r !== null);
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(payload, context);
}
