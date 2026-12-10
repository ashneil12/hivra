import "server-only";

import {
  checkDomainAndPorts,
  checkPanelHealth,
  evaluateServerCheckReport,
  type NetworkCheckDeps,
} from "./install-checks";
import { INSTALL_TARGETS, planInstall, type InstallPlanAnswers } from "./install-plan";

export const INSTALL_MCP_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

export const INSTALL_MCP_INSTRUCTIONS = [
  "Hivra is the open-source, self-hostable control plane for AI agent computers.",
  "This MCP server helps install self-hosted Hivra or connect Linux/Proxmox/spare-laptop hosts.",
  "It never executes commands itself: you run commands via the user's shell or SSH after explicit approval.",
  "Rules:",
  "1. Call plan_install first with whatever the user already told you, ask any returned questions, then call plan_install again until ready=true.",
  "2. Always show mutating install commands to the user and wait for explicit approval before running them.",
  "3. Never ask for, accept, or pass passwords, private keys, or API tokens through chat.",
].join("\n");

export const INSTALL_MCP_TOOLS = [
  {
    name: "get_latest_release",
    description: "Return the latest Hivra self-host container image and release reference. Read-only.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "plan_install",
    description: "Interactive install planner. Pass known answers to receive remaining questions or ordered install steps.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: [...INSTALL_TARGETS] },
        ssh: { type: "string", description: "SSH target like root@server.example.com or ~/.ssh/config alias." },
        domain: { type: "string", description: "Public FQDN like panel.example.com." },
        autoHttps: { type: "boolean", description: "Use zero-domain sslip.io HTTPS when no custom domain is ready." },
        tunnel: { type: "boolean", description: "Deploy behind a Cloudflare Tunnel with ports 80/443 closed." },
        dir: { type: "string", description: "Install directory path." },
        port: { type: "integer", minimum: 1, maximum: 65535 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "check_server_report",
    description: "Parse output from 'install.sh --check' into actionable ok/warn/fail diagnostics.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["report"],
      properties: {
        report: { type: "string", description: "Raw stdout printed by install.sh --check." },
        local: { type: "boolean", description: "True when evaluating a local macOS/Linux preview install." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "check_domain_and_ports",
    description: "Verify public DNS resolution and ports 80/443 reachability for a self-host domain.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["domain"],
      properties: {
        domain: { type: "string", description: "Public FQDN to check." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "check_panel_health",
    description: "Verify that https://<domain>/api/self-host/health answers healthy.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: "object",
      required: ["domain"],
      properties: {
        domain: { type: "string", description: "Public FQDN of the installed Hivra panel." },
      },
      additionalProperties: false,
    },
  },
] as const;

export interface InstallMcpRuntimeOptions {
  allowNetworkCheck?: () => boolean;
  networkDeps?: NetworkCheckDeps;
  release?: { version: string; image: string };
}

function jsonRpcResult(id: unknown, result: unknown) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcError(id: unknown, code: number, message: string) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function toolTextResult(id: unknown, data: unknown, isError = false) {
  return jsonRpcResult(id, {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    isError,
  });
}

async function handleSingleMessage(
  msg: unknown,
  options: InstallMcpRuntimeOptions,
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
  if (!("id" in record)) {
    return null; // notification
  }

  const id = record.id;
  const params = (record.params && typeof record.params === "object" ? record.params : {}) as Record<string, unknown>;
  const release = options.release ?? {
    version: process.env.HIVRA_PANEL_VERSION?.trim() || "latest",
    image: "ghcr.io/ashneil12/hivra:latest",
  };

  switch (record.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
      const protocolVersion = (INSTALL_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked)
        ? asked
        : INSTALL_MCP_PROTOCOL_VERSIONS[0];
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "hivra-install", title: "Hivra Install", version: "1.0.0" },
        instructions: INSTALL_MCP_INSTRUCTIONS,
      });
    }
    case "ping":
      return jsonRpcResult(id, {});
    case "tools/list":
      return jsonRpcResult(id, { tools: INSTALL_MCP_TOOLS });
    case "resources/list":
      return jsonRpcResult(id, { resources: [] });
    case "prompts/list":
      return jsonRpcResult(id, { prompts: [] });
    case "tools/call": {
      const name = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments && typeof params.arguments === "object" ? params.arguments : {}) as Record<string, unknown>;

      if (name === "get_latest_release") {
        return toolTextResult(id, release);
      }
      if (name === "plan_install") {
        return toolTextResult(id, planInstall(args as InstallPlanAnswers, release));
      }
      if (name === "check_server_report") {
        const evaluation = evaluateServerCheckReport(String(args.report || ""), {
          local: args.local === true,
        });
        return toolTextResult(id, evaluation, !evaluation.canInstall);
      }
      if (name === "check_domain_and_ports" || name === "check_panel_health") {
        if (options.allowNetworkCheck && !options.allowNetworkCheck()) {
          return toolTextResult(id, { ok: false, error: "Rate limit exceeded for network checks. Try again in a minute." }, true);
        }
        const domain = typeof args.domain === "string" ? args.domain : "";
        const result =
          name === "check_domain_and_ports"
            ? await checkDomainAndPorts(domain, options.networkDeps)
            : await checkPanelHealth(domain, options.networkDeps);
        return toolTextResult(id, result, !result.ok);
      }
      return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
    }
    default:
      return jsonRpcError(id, -32601, `Method not found: ${record.method}`);
  }
}

export async function handleInstallMcpPayload(
  payload: unknown,
  options: InstallMcpRuntimeOptions = {},
): Promise<Record<string, unknown> | Record<string, unknown>[] | null> {
  if (Array.isArray(payload) && payload.length > 25) {
    return jsonRpcError(null, -32600, "JSON-RPC batch size exceeds maximum of 25 requests");
  }
  if (Array.isArray(payload) && payload.length > 0) {
    const responses = (
      await Promise.all(payload.map((entry) => handleSingleMessage(entry, options)))
    ).filter((r): r is Record<string, unknown> => r !== null);
    return responses.length > 0 ? responses : null;
  }
  return handleSingleMessage(payload, options);
}
