import "server-only";

import crypto from "node:crypto";
import { z } from "zod";

import { CUSTOM_SERVICE_STARTERS } from "@/lib/custom-services";
import {
  executeGvisorComputerCommand,
  GvisorComputerError,
  mutateGvisorComputer,
  observeGvisorComputer,
} from "@/lib/hivra/gvisor-computer-service";
import { sanitizeHivraAgentRow } from "@/lib/hivra/agent-llm";
import { launchHivraAgentForUser } from "@/lib/hivra/launch-agent";
import { isActiveComputeStatus } from "@/lib/hivra/resource-gate";
import {
  hasCliScope,
  type CliHubScope,
  type ResolvedHubUser,
} from "@/lib/infrastructure/cli-auth";
import { listLanHostNodes } from "@/lib/infrastructure/lan-hosts";
import {
  CreateCustomServiceInputSchema,
  UpdateCustomServiceInputSchema,
  createCustomServiceForUser,
  deleteCustomServiceForUser,
  listCustomServicesForUser,
  listHermesInstancesForUser,
  updateCustomServiceForUser,
} from "@/lib/services/custom-services-service";
import { supabaseAdmin } from "@/lib/supabase";

export const CLI_MCP_PROTOCOL_VERSION = "2025-03-26";
export const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set(["2025-03-26", "2024-11-05"]);
export const CLI_MCP_SERVER_INFO = {
  name: "hivra",
  version: "1.0.0",
} as const;

export const CLI_MCP_INSTRUCTIONS = [
  "You are connected to the user's Hivra account via Remote MCP.",
  "Use hivra_list_instances to discover their Hermes computers and hivra_create_custom_service / hivra_update_custom_service / hivra_list_custom_services / hivra_delete_custom_service to host scoped HTTPS services on their Pro+ Hermes computers.",
  "Use hivra_list_computers, hivra_launch_computer, hivra_computer_lifecycle, and hivra_exec_on_computer for on-demand Hivra cloud sandboxes.",
  "Every custom service authToken (hsvc_...) is returned only once on creation or rotation — save or show it clearly to the user.",
].join(" ");

export interface CliMcpToolDefinition {
  name: string;
  description: string;
  requiredScopes: readonly CliHubScope[];
  anyScope?: boolean;
  inputSchema: Record<string, unknown>;
}

export const CLI_MCP_TOOLS: readonly CliMcpToolDefinition[] = [
  {
    name: "hivra_whoami",
    description:
      "Confirm the connected Hivra account, granted token scopes, and summary counts of Hermes instances, cloud computers, and paired LAN hosts.",
    requiredScopes: ["computers:read", "hosts:read"],
    anyScope: true,
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_instances",
    description:
      "List the user's Hermes computers (ID, name, status, gateway URL, custom service count) and whether their plan supports Custom Services.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_custom_services",
    description:
      "List custom HTTPS services configured on a Hermes computer. Set probe=true to check live listening status and redacted log tails.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      required: ["instance"],
      properties: {
        instance: {
          type: "string",
          description: "Hermes computer ID or exact name (from hivra_list_instances).",
        },
        probe: {
          type: "boolean",
          description: "When true, SSH-probes live listening status and recent redacted logs.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_create_custom_service",
    description:
      "Create a scoped HTTPS custom service on a Pro+ Hermes computer at /services/<slug>. Optionally scaffolds a starter app (python-sqlite or node-http) and returns the one-time hsvc_ auth token.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "name", "slug", "port"],
      properties: {
        instance: {
          type: "string",
          description: "Hermes computer ID or exact name.",
        },
        name: { type: "string", description: "Display name (1-64 chars)." },
        slug: {
          type: "string",
          description: "URL path segment under /services/<slug> (lowercase letters, digits, hyphens).",
        },
        port: {
          type: "integer",
          description: "Local TCP port the service listens on inside the container (e.g. 8100).",
        },
        startCommand: {
          type: "string",
          description: "Optional background command supervised across restarts (e.g. 'python3 server.py').",
        },
        workingDir: {
          type: "string",
          description: "Working directory under /workspace or /home/hermes/.hermes (default /workspace).",
        },
        enabled: { type: "boolean", description: "Whether the service route is enabled (default true)." },
        scaffoldStarter: {
          type: "string",
          enum: [...CUSTOM_SERVICE_STARTERS],
          description: "Optional non-destructive starter file to create if not already present.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_update_custom_service",
    description:
      "Edit, toggle enabled, restart (restart=true), or rotate the scoped auth token (rotateToken=true) on a Hermes custom service.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "service"],
      properties: {
        instance: { type: "string", description: "Hermes computer ID or exact name." },
        service: { type: "string", description: "Custom service ID or slug." },
        name: { type: "string" },
        slug: { type: "string" },
        port: { type: "integer" },
        startCommand: { type: ["string", "null"] },
        workingDir: { type: ["string", "null"] },
        enabled: { type: "boolean" },
        restart: { type: "boolean", description: "Restart the supervised background service." },
        rotateToken: {
          type: "boolean",
          description: "Mint a new scoped hsvc_ token and immediately invalidate the old one.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_delete_custom_service",
    description: "Remove a custom service route and stop its supervised process on a Hermes computer.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["instance", "service"],
      properties: {
        instance: { type: "string", description: "Hermes computer ID or exact name." },
        service: { type: "string", description: "Custom service ID or slug." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_list_computers",
    description: "List active Hivra cloud computers (sandboxes) and paired home/office LAN hosts.",
    requiredScopes: ["computers:read"],
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hivra_launch_computer",
    description: "Launch an on-demand Hivra cloud computer (linux-terminal, claude-code, codex, hermes, etc.).",
    requiredScopes: ["computers:launch"],
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: { type: "string", description: "Computer name (1-60 chars)." },
        type: {
          type: "string",
          enum: ["linux-terminal", "claude-code", "codex", "hermes", "openclaw", "agent-zero", "aeon"],
          default: "linux-terminal",
        },
        cpu: { type: "number", minimum: 0.5, maximum: 32, default: 2 },
        ram: { type: "integer", minimum: 1, maximum: 128, default: 4 },
        targetId: { type: "string", description: "Optional self-managed target UUID." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_computer_lifecycle",
    description: "Inspect, start, stop, or resize a Hivra gVisor cloud computer.",
    requiredScopes: ["computers:manage"],
    inputSchema: {
      type: "object",
      required: ["computer", "action"],
      properties: {
        computer: { type: "string", description: "Cloud computer ID or exact name." },
        action: { type: "string", enum: ["inspect", "start", "stop", "resize"] },
        cpu: { type: "number", minimum: 0.5, maximum: 32 },
        ramGb: { type: "integer", minimum: 1, maximum: 128 },
      },
      additionalProperties: false,
    },
  },
  {
    name: "hivra_exec_on_computer",
    description: "Run a shell command or argv array inside a running Hivra gVisor cloud computer.",
    requiredScopes: ["computers:exec"],
    inputSchema: {
      type: "object",
      required: ["computer"],
      properties: {
        computer: { type: "string", description: "Cloud computer ID or exact name." },
        command: { type: "string", description: "Shell command to run." },
        argv: {
          type: "array",
          items: { type: "string" },
          description: "Alternative argv array instead of a shell command string.",
        },
      },
      additionalProperties: false,
    },
  },
];

export interface CliMcpContext {
  resolved: ResolvedHubUser;
  hubUrl: string;
  checkRateLimit?: (routeKey: string, limit: number, windowMs: number) => string | null;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EmptyArgsSchema = z.object({}).strict();

const ListCustomServicesArgsSchema = z.object({
  instance: z.string().trim().min(1).max(120),
  probe: z.boolean().optional(),
}).strict();

const CreateCustomServiceArgsSchema = CreateCustomServiceInputSchema.extend({
  instance: z.string().trim().min(1).max(120),
}).strict();

const UpdateCustomServiceArgsSchema = z.object({
  instance: z.string().trim().min(1).max(120),
  service: z.string().trim().min(1).max(120),
  name: z.string().min(1).max(64).optional(),
  slug: z.string().min(1).max(32).optional(),
  port: z.coerce.number().int().optional(),
  startCommand: z.string().max(1000).optional().nullable(),
  workingDir: z.string().max(256).optional().nullable(),
  enabled: z.boolean().optional(),
  rotateToken: z.boolean().optional(),
  restart: z.boolean().optional(),
}).strict();

const DeleteCustomServiceArgsSchema = z.object({
  instance: z.string().trim().min(1).max(120),
  service: z.string().trim().min(1).max(120),
}).strict();

const LaunchComputerArgsSchema = z.object({
  name: z.string().trim().min(1).max(60),
  type: z
    .enum(["linux-terminal", "claude-code", "codex", "hermes", "openclaw", "agent-zero", "aeon"])
    .default("linux-terminal"),
  cpu: z.number().min(0.5).max(32).default(2),
  ram: z.number().int().min(1).max(128).default(4),
  targetId: z.string().uuid().optional(),
}).strict();

const ComputerLifecycleArgsSchema = z.object({
  computer: z.string().trim().min(1).max(120),
  action: z.enum(["inspect", "start", "stop", "resize"]),
  cpu: z.number().min(0.5).max(32).optional(),
  ramGb: z.number().int().min(1).max(128).optional(),
}).strict();

const ExecOnComputerArgsSchema = z.object({
  computer: z.string().trim().min(1).max(120),
  command: z.string().trim().min(1).max(16 * 1024).optional(),
  argv: z.array(z.string().min(1).max(4096)).min(1).max(32).optional(),
}).strict().refine(
  (v) => Boolean(v.command) !== Boolean(v.argv),
  "Provide exactly one of 'command' or 'argv'.",
).refine(
  (v) => !v.argv || v.argv.reduce((sum, item) => sum + Buffer.byteLength(item), 0) <= 16 * 1024,
  "Command arguments exceed 16 KB limit.",
);

function toolAllowed(resolved: ResolvedHubUser, tool: CliMcpToolDefinition): boolean {
  if (tool.anyScope) {
    return tool.requiredScopes.some((scope) => hasCliScope(resolved, scope));
  }
  return tool.requiredScopes.every((scope) => hasCliScope(resolved, scope));
}

function toolResult(payload: unknown, isError = false) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

async function listUserCloudComputers(userId: string) {
  if (!supabaseAdmin) {
    throw new Error("Database unavailable.");
  }
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select(
      "id, name, status, type, computer_substrate, deployment_mode, gvisor_sandbox_id, cpu, ram, created_at",
    )
    .eq("user_id", userId)
    .neq("status", "deleted")
    .order("created_at", { ascending: false })
    .limit(100);

  if (error) {
    throw new Error("Failed to list computers.");
  }

  return (Array.isArray(data) ? data : [])
    .filter((row) => isActiveComputeStatus((row as { status?: unknown }).status))
    .map((row) => {
      const record = row as Record<string, unknown>;
      const substrate =
        typeof record.computer_substrate === "string" ? record.computer_substrate : null;
      const execSupported = Boolean(record.gvisor_sandbox_id) || substrate === "gvisor";
      return {
        id: String(record.id),
        name: String(record.name || record.id),
        status: String(record.status || "unknown"),
        type: typeof record.type === "string" ? record.type : null,
        substrate,
        deploymentMode: typeof record.deployment_mode === "string" ? record.deployment_mode : null,
        cpu: typeof record.cpu === "number" ? record.cpu : null,
        ram: typeof record.ram === "number" ? record.ram : null,
        execSupported,
        createdAt: typeof record.created_at === "string" ? record.created_at : null,
      };
    });
}

async function resolveCloudComputerId(userId: string, nameOrId: string): Promise<string> {
  const key = nameOrId.trim();
  if (UUID_REGEX.test(key)) return key;
  const computers = await listUserCloudComputers(userId);
  const needle = key.toLowerCase();
  const matches = computers.filter((c) => c.name.trim().toLowerCase() === needle);
  if (matches.length === 0) {
    throw new Error(`Cloud computer "${key}" not found.`);
  }
  if (matches.length > 1) {
    throw new Error(`Multiple cloud computers are named "${key}". Specify the computer ID instead.`);
  }
  return matches[0].id;
}

async function callCliMcpTool(
  name: string,
  rawArgs: unknown,
  context: CliMcpContext,
) {
  const tool = CLI_MCP_TOOLS.find((t) => t.name === name);
  if (!tool) {
    return toolResult({ error: `Unknown tool: ${name}` }, true);
  }
  if (!toolAllowed(context.resolved, tool)) {
    return toolResult(
      {
        error: `Token lacks required scope (${tool.requiredScopes.join(tool.anyScope ? " or " : ", ")}) for ${name}.`,
      },
      true,
    );
  }

  const args = rawArgs && typeof rawArgs === "object" ? rawArgs : {};

  try {
    switch (name) {
      case "hivra_whoami": {
        const empty = EmptyArgsSchema.safeParse(args);
        if (!empty.success) {
          return toolResult({ error: empty.error.issues[0]?.message ?? "Unexpected arguments." }, true);
        }
        const [instancesRes, computers, lanHosts] = await Promise.all([
          hasCliScope(context.resolved, "computers:read")
            ? listHermesInstancesForUser(context.resolved.userId)
            : Promise.resolve(null),
          hasCliScope(context.resolved, "computers:read")
            ? listUserCloudComputers(context.resolved.userId)
            : Promise.resolve([]),
          hasCliScope(context.resolved, "hosts:read")
            ? listLanHostNodes(context.resolved.userId)
            : Promise.resolve([]),
        ]);
        return toolResult({
          connected: true,
          hubUrl: context.hubUrl,
          tokenId: context.resolved.tokenId ?? null,
          scopes: context.resolved.scopes ?? [],
          counts: {
            hermesInstances: instancesRes && instancesRes.ok ? instancesRes.data.instances.length : 0,
            cloudComputers: computers.length,
            lanHosts: lanHosts.length,
          },
          eligibleForCustomServices:
            instancesRes && instancesRes.ok ? instancesRes.data.eligibleForCustomServices : null,
        });
      }

      case "hivra_list_instances": {
        const empty = EmptyArgsSchema.safeParse(args);
        if (!empty.success) {
          return toolResult({ error: empty.error.issues[0]?.message ?? "Unexpected arguments." }, true);
        }
        const res = await listHermesInstancesForUser(context.resolved.userId);
        return res.ok ? toolResult(res.data) : toolResult({ error: res.error }, true);
      }

      case "hivra_list_custom_services": {
        const parsed = ListCustomServicesArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        if (parsed.data.probe === true) {
          const limited = context.checkRateLimit?.("cli_custom_service_probe", 15, 60_000);
          if (limited) return toolResult({ error: limited }, true);
        }
        const res = await listCustomServicesForUser(context.resolved.userId, parsed.data.instance, {
          probe: parsed.data.probe === true,
          allowNameLookup: true,
        });
        return res.ok ? toolResult(res.data) : toolResult({ error: res.error }, true);
      }

      case "hivra_create_custom_service": {
        const limited = context.checkRateLimit?.("cli_custom_service_mutate", 20, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = CreateCustomServiceArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const { instance, ...serviceInput } = parsed.data;
        const res = await createCustomServiceForUser(context.resolved.userId, instance, serviceInput, {
          allowNameLookup: true,
        });
        return res.ok ? toolResult(res.data) : toolResult({ error: res.error }, true);
      }

      case "hivra_update_custom_service": {
        const limited = context.checkRateLimit?.("cli_custom_service_mutate", 20, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = UpdateCustomServiceArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const { instance, service, ...patch } = parsed.data;
        const validatedPatch = UpdateCustomServiceInputSchema.safeParse(patch);
        if (!validatedPatch.success) {
          return toolResult(
            { error: validatedPatch.error.issues[0]?.message ?? "No changes provided." },
            true,
          );
        }
        const res = await updateCustomServiceForUser(
          context.resolved.userId,
          instance,
          service,
          validatedPatch.data,
          { allowNameLookup: true },
        );
        return res.ok ? toolResult(res.data) : toolResult({ error: res.error }, true);
      }

      case "hivra_delete_custom_service": {
        const limited = context.checkRateLimit?.("cli_custom_service_mutate", 20, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = DeleteCustomServiceArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const res = await deleteCustomServiceForUser(
          context.resolved.userId,
          parsed.data.instance,
          parsed.data.service,
          { allowNameLookup: true },
        );
        return res.ok ? toolResult(res.data) : toolResult({ error: res.error }, true);
      }

      case "hivra_list_computers": {
        const empty = EmptyArgsSchema.safeParse(args);
        if (!empty.success) {
          return toolResult({ error: empty.error.issues[0]?.message ?? "Unexpected arguments." }, true);
        }
        const [computers, lanHosts] = await Promise.all([
          listUserCloudComputers(context.resolved.userId),
          hasCliScope(context.resolved, "hosts:read")
            ? listLanHostNodes(context.resolved.userId)
            : Promise.resolve([]),
        ]);
        return toolResult({ computers, lanHosts });
      }

      case "hivra_launch_computer": {
        const limited = context.checkRateLimit?.("cli_computer_launch", 10, 5 * 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = LaunchComputerArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const launchBody: Record<string, unknown> = {
          type: parsed.data.type,
          name: parsed.data.name,
          cpu: parsed.data.cpu,
          ram: parsed.data.ram,
          launchRequestId: crypto.randomUUID(),
          deployment: parsed.data.targetId
            ? { mode: "self-managed", targetId: parsed.data.targetId }
            : { mode: "hivra-managed" },
        };
        if (parsed.data.type === "linux-terminal") {
          launchBody.computerProfile = "linux-terminal";
          launchBody.maximumCpu = parsed.data.cpu;
          launchBody.maximumRam = parsed.data.ram;
        }
        const response = await launchHivraAgentForUser(context.resolved.userId, launchBody);
        const body = await response.json().catch(() => ({}));
        return toolResult(body, !response.ok);
      }

      case "hivra_computer_lifecycle": {
        const parsed = ComputerLifecycleArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const computerId = await resolveCloudComputerId(context.resolved.userId, parsed.data.computer);
        if (parsed.data.action === "inspect") {
          const observed = await observeGvisorComputer(context.resolved.userId, computerId);
          return toolResult(observed);
        }
        const limited = context.checkRateLimit?.("cli_computer_mutate", 20, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const mutated = await mutateGvisorComputer(context.resolved.userId, computerId, {
          action: parsed.data.action,
          cpu: parsed.data.cpu,
          ramGb: parsed.data.ramGb,
        });
        const safeMutated =
          mutated && typeof mutated === "object"
            ? sanitizeHivraAgentRow(mutated as Record<string, unknown>)
            : mutated;
        return toolResult(safeMutated);
      }

      case "hivra_exec_on_computer": {
        const limited = context.checkRateLimit?.("cli_computer_exec", 20, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = ExecOnComputerArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const computerId = await resolveCloudComputerId(context.resolved.userId, parsed.data.computer);
        const argv = parsed.data.argv ?? ["/bin/sh", "-lc", parsed.data.command!];
        const execResult = await executeGvisorComputerCommand(
          context.resolved.userId,
          computerId,
          argv,
        );
        return toolResult(execResult);
      }

      default:
        return toolResult({ error: `Unknown tool: ${name}` }, true);
    }
  } catch (error) {
    if (error instanceof GvisorComputerError) {
      return toolResult({ error: error.message, code: error.code }, true);
    }
    return toolResult(
      { error: error instanceof Error ? error.message : "Tool execution failed." },
      true,
    );
  }
}

export async function handleCliMcpRequest(
  rpcBody: unknown,
  context: CliMcpContext,
): Promise<Record<string, unknown> | null> {
  if (
    !rpcBody ||
    typeof rpcBody !== "object" ||
    Array.isArray(rpcBody) ||
    (rpcBody as Record<string, unknown>).jsonrpc !== "2.0" ||
    typeof (rpcBody as Record<string, unknown>).method !== "string"
  ) {
    const id =
      rpcBody && typeof rpcBody === "object" && Object.prototype.hasOwnProperty.call(rpcBody, "id")
        ? (rpcBody as Record<string, unknown>).id
        : null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32600, message: "Invalid JSON-RPC 2.0 request" },
    };
  }

  const msg = rpcBody as {
    jsonrpc: "2.0";
    id?: string | number | null;
    method: string;
    params?: Record<string, unknown>;
  };

  const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id") || msg.id === undefined;

  if (msg.method === "notifications/initialized" || msg.method === "notifications/cancelled") {
    return null;
  }

  if (msg.method === "initialize") {
    const requested =
      typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
    const negotiatedVersion = SUPPORTED_MCP_PROTOCOL_VERSIONS.has(requested)
      ? requested
      : CLI_MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: {
        protocolVersion: negotiatedVersion,
        capabilities: { tools: {} },
        serverInfo: CLI_MCP_SERVER_INFO,
        instructions: CLI_MCP_INSTRUCTIONS,
      },
    };
  }

  if (msg.method === "ping") {
    return isNotification ? null : { jsonrpc: "2.0", id: msg.id ?? null, result: {} };
  }

  if (msg.method === "tools/list") {
    if (isNotification) return null;
    const tools = CLI_MCP_TOOLS.filter((tool) => toolAllowed(context.resolved, tool)).map(
      ({ name, description, inputSchema }) => ({
        name,
        description,
        inputSchema,
      }),
    );
    return {
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: { tools },
    };
  }

  if (msg.method === "tools/call") {
    const params = msg.params;
    if (
      !params ||
      typeof params !== "object" ||
      Array.isArray(params) ||
      typeof params.name !== "string" ||
      !params.name.trim()
    ) {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32602, message: "Invalid params: expected object with string tool name." },
          };
    }
    const rawArgs = params.arguments;
    if (
      rawArgs !== undefined &&
      (rawArgs === null || typeof rawArgs !== "object" || Array.isArray(rawArgs))
    ) {
      return isNotification
        ? null
        : {
            jsonrpc: "2.0",
            id: msg.id ?? null,
            error: { code: -32602, message: "Invalid params: arguments must be a JSON object." },
          };
    }
    const result = await callCliMcpTool(params.name.trim(), rawArgs ?? {}, context);
    return isNotification ? null : { jsonrpc: "2.0", id: msg.id ?? null, result };
  }

  if (isNotification) return null;
  return {
    jsonrpc: "2.0",
    id: msg.id ?? null,
    error: { code: -32601, message: `Method not found: ${msg.method}` },
  };
}
