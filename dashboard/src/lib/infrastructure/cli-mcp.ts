import "server-only";

import crypto from "node:crypto";
import { z } from "zod";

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
  type ResolvedHubUser,
} from "@/lib/infrastructure/cli-auth";
import {
  CLI_MCP_INSTRUCTIONS,
  CLI_MCP_PROTOCOL_VERSION,
  CLI_MCP_SERVER_INFO,
  CLI_MCP_TOOLS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type CliMcpToolDefinition,
} from "@/lib/infrastructure/cli-mcp-tools";
import { resolveCliDeploymentDestination } from "@/lib/infrastructure/cli-placement";
import { listLanHostNodes } from "@/lib/infrastructure/lan-hosts";
import {
  CreateCustomServiceInputSchema,
  UpdateCustomServiceInputSchema,
  createCustomServiceForUser,
  deleteCustomServiceForUser,
  escapeIlikeExact,
  listCustomServicesForUser,
  listHermesInstancesForUser,
  updateCustomServiceForUser,
} from "@/lib/services/custom-services-service";
import {
  AUDIT_ACTOR_CLASSES,
  BREAK_GLASS_GRANTEE_TYPES,
  BREAK_GLASS_MAX_TTL_SECONDS,
  BREAK_GLASS_MIN_TTL_SECONDS,
  BREAK_GLASS_SCOPES,
  BREAK_GLASS_TOKEN_PATTERN,
  EncryptedAccessError,
  createBreakGlassGrantForOwner,
  listBreakGlassGrantsForOwner,
  readInstanceAttestationForOwner,
  readUnifiedAccessLogForOwner,
  revokeBreakGlassGrantForOwner,
} from "@/lib/security/encrypted-sandboxes";
import { supabaseAdmin } from "@/lib/supabase";

export {
  CLI_MCP_INSTRUCTIONS,
  CLI_MCP_PROTOCOL_VERSION,
  CLI_MCP_SERVER_INFO,
  CLI_MCP_TOOLS,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type CliMcpToolDefinition,
};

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

const EncryptionPostureArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
}).strict();

const ListAccessGrantsArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  limit: z.number().int().min(1).max(100).optional(),
}).strict();

const ReadAccessLogArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  verify: z.boolean().default(true),
  limit: z.number().int().min(1).max(1000).optional(),
  actorClass: z.enum(AUDIT_ACTOR_CLASSES).optional(),
}).strict();

const RevokeAccessGrantArgsSchema = z.object({
  grantId: z.string().uuid(),
  targetType: z.enum(["computer", "sandbox"]).optional(),
  targetId: z.string().trim().min(1).max(120).optional(),
}).strict();

const RequestAccessGrantArgsSchema = z.object({
  targetType: z.enum(["computer", "sandbox"]),
  targetId: z.string().trim().min(1).max(120),
  scopes: z.array(z.enum(BREAK_GLASS_SCOPES)).min(1).max(BREAK_GLASS_SCOPES.length),
  ttlSeconds: z
    .number()
    .int()
    .min(BREAK_GLASS_MIN_TTL_SECONDS)
    .max(BREAK_GLASS_MAX_TTL_SECONDS)
    .default(1800),
  granteeType: z.enum(BREAK_GLASS_GRANTEE_TYPES).default("hivra_support"),
  granteeLabel: z.string().trim().min(1).max(120),
  granteeActorId: z.string().trim().min(1).max(120).optional(),
  reason: z.string().trim().min(1).max(500),
}).strict();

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
  if (!supabaseAdmin) {
    throw new Error("Database unavailable.");
  }
  const { data, error } = await supabaseAdmin
    .from("hivra_agents")
    .select("id, name, status")
    .eq("user_id", userId)
    .neq("status", "deleted")
    .ilike("name", escapeIlikeExact(key))
    .limit(5);
  if (error) {
    throw new Error("Failed to resolve cloud computer.");
  }
  const matches = (Array.isArray(data) ? data : []).filter((row) =>
    isActiveComputeStatus((row as { status?: unknown }).status),
  );
  if (matches.length === 0) {
    throw new Error(`Cloud computer "${key}" not found.`);
  }
  if (matches.length > 1) {
    throw new Error(`Multiple cloud computers are named "${key}". Specify the computer ID instead.`);
  }
  return String((matches[0] as { id: unknown }).id);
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
        const canExecuteCommands = hasCliScope(context.resolved, "computers:exec");
        if (
          !canExecuteCommands &&
          typeof parsed.data.startCommand === "string" &&
          parsed.data.startCommand.trim().length > 0
        ) {
          return toolResult(
            {
              error: "Token lacks required scope: computers:exec to configure a custom service startCommand.",
              code: "insufficient_scope",
            },
            true,
          );
        }
        const { instance, ...serviceInput } = parsed.data;
        const res = await createCustomServiceForUser(context.resolved.userId, instance, serviceInput, {
          allowNameLookup: true,
          canExecuteCommands,
        });
        return res.ok
          ? toolResult(res.data)
          : toolResult({ error: res.error, ...(res.code ? { code: res.code } : {}) }, true);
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
        const canExecuteCommands = hasCliScope(context.resolved, "computers:exec");
        if (
          !canExecuteCommands &&
          typeof validatedPatch.data.startCommand === "string" &&
          validatedPatch.data.startCommand.trim().length > 0
        ) {
          return toolResult(
            {
              error: "Token lacks required scope: computers:exec to configure a custom service startCommand.",
              code: "insufficient_scope",
            },
            true,
          );
        }
        const res = await updateCustomServiceForUser(
          context.resolved.userId,
          instance,
          service,
          validatedPatch.data,
          { allowNameLookup: true, canExecuteCommands },
        );
        return res.ok
          ? toolResult(res.data)
          : toolResult({ error: res.error, ...(res.code ? { code: res.code } : {}) }, true);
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
        const resolvedDeployment = await resolveCliDeploymentDestination(
          context.resolved.userId,
          parsed.data.targetId,
        );
        if (!resolvedDeployment.ok) {
          return toolResult({ error: resolvedDeployment.error }, true);
        }
        const launchBody: Record<string, unknown> = {
          type: parsed.data.type,
          name: parsed.data.name,
          cpu: parsed.data.cpu,
          ram: parsed.data.ram,
          launchRequestId: crypto.randomUUID(),
          deployment: resolvedDeployment.deployment,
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

      case "hivra_get_encryption_posture": {
        const parsed = EncryptionPostureArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const instanceId = await resolveCloudComputerId(context.resolved.userId, parsed.data.targetId);
        const posture = await readInstanceAttestationForOwner({
          userId: context.resolved.userId,
          instanceId,
        });
        return toolResult(posture);
      }

      case "hivra_list_access_grants": {
        const parsed = ListAccessGrantsArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const instanceId = await resolveCloudComputerId(context.resolved.userId, parsed.data.targetId);
        const listed = await listBreakGlassGrantsForOwner({
          userId: context.resolved.userId,
          instanceId,
          limit: parsed.data.limit,
        });
        return toolResult(listed);
      }

      case "hivra_read_access_log": {
        const parsed = ReadAccessLogArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const instanceId = await resolveCloudComputerId(context.resolved.userId, parsed.data.targetId);
        const logResult = await readUnifiedAccessLogForOwner({
          userId: context.resolved.userId,
          instanceId,
          verify: parsed.data.verify,
          limit: parsed.data.limit,
          actorClass: parsed.data.actorClass ?? null,
        });
        return toolResult(logResult);
      }

      case "hivra_revoke_access_grant": {
        const limited = context.checkRateLimit?.("cli_access_grant_revoke", 30, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = RevokeAccessGrantArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const expectedInstanceId = parsed.data.targetId
          ? await resolveCloudComputerId(context.resolved.userId, parsed.data.targetId)
          : undefined;
        const revoked = await revokeBreakGlassGrantForOwner({
          userId: context.resolved.userId,
          grantId: parsed.data.grantId,
          ...(expectedInstanceId ? { expectedInstanceId } : {}),
        });
        return toolResult(revoked);
      }

      case "hivra_request_access_grant": {
        const limited = context.checkRateLimit?.("cli_access_grant_request", 10, 60_000);
        if (limited) return toolResult({ error: limited }, true);
        const parsed = RequestAccessGrantArgsSchema.safeParse(args);
        if (!parsed.success) {
          return toolResult({ error: parsed.error.issues[0]?.message ?? "Invalid arguments." }, true);
        }
        const instanceId = await resolveCloudComputerId(context.resolved.userId, parsed.data.targetId);
        // Security invariant: MCP NEVER mints directly and NEVER receives raw hbg_ tokens.
        const created = await createBreakGlassGrantForOwner({
          userId: context.resolved.userId,
          instanceId,
          hubOrigin: context.hubUrl,
          authChannel: "mcp",
          sessionOrigin: "cli",
          body: {
            mode: "pending_approval",
            scopes: parsed.data.scopes,
            ttlSeconds: parsed.data.ttlSeconds,
            granteeType: parsed.data.granteeType,
            granteeLabel: parsed.data.granteeLabel,
            ...(parsed.data.granteeActorId ? { granteeActorId: parsed.data.granteeActorId } : {}),
            reason: parsed.data.reason,
          },
        });
        if (created.kind !== "pending_approval") {
          return toolResult(
            {
              error: "MCP temporary access requests must create a pending approval request.",
              code: "step_up_required",
            },
            true,
          );
        }
        const safePayload = {
          grantId: created.grant.grantId,
          status: created.grant.status,
          targetType: created.grant.targetType,
          targetId: created.grant.instanceId,
          approvalUrl: created.approvalUrl,
          expiresAt: created.approvalExpiresAt,
          requestedTtlSeconds: created.grant.requestedTtlSeconds,
          scopes: created.grant.scopes,
          grantee: created.grant.grantee,
          reason: created.grant.reason,
          message: created.message,
        };
        if (BREAK_GLASS_TOKEN_PATTERN.test(JSON.stringify(safePayload))) {
          return toolResult({ error: "Refused to return break-glass token material to MCP." }, true);
        }
        return toolResult(safePayload);
      }

      default:
        return toolResult({ error: `Unknown tool: ${name}` }, true);
    }
  } catch (error) {
    if (error instanceof EncryptedAccessError) {
      return toolResult(
        {
          error: error.message,
          code: error.code,
          ...(error.details ? { details: error.details } : {}),
        },
        true,
      );
    }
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

export const MAX_MCP_BATCH_SIZE = 10;

const READ_ONLY_BATCH_TOOLS = new Set([
  "hivra_whoami",
  "hivra_list_instances",
  "hivra_list_computers",
  "hivra_get_encryption_posture",
  "hivra_list_access_grants",
  "hivra_read_access_log",
]);

function isReadOnlyMcpRpc(entry: unknown): boolean {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const msg = entry as { method?: unknown; params?: Record<string, unknown> };
  if (
    msg.method === "initialize" ||
    msg.method === "ping" ||
    msg.method === "tools/list" ||
    msg.method === "notifications/initialized" ||
    msg.method === "notifications/cancelled"
  ) {
    return true;
  }
  if (msg.method === "tools/call") {
    const toolName = typeof msg.params?.name === "string" ? msg.params.name.trim() : "";
    if (READ_ONLY_BATCH_TOOLS.has(toolName)) return true;
    if (toolName === "hivra_list_custom_services") {
      const args = msg.params?.arguments as Record<string, unknown> | undefined;
      return args?.probe !== true;
    }
  }
  return false;
}

export async function handleCliMcpPayload(
  rpcPayload: unknown,
  context: CliMcpContext,
): Promise<Record<string, unknown> | Record<string, unknown>[] | null> {
  if (!Array.isArray(rpcPayload)) {
    return handleCliMcpRequest(rpcPayload, context);
  }
  if (rpcPayload.length === 0 || rpcPayload.length > MAX_MCP_BATCH_SIZE) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: {
        code: -32600,
        message: `Invalid JSON-RPC batch: expected 1 to ${MAX_MCP_BATCH_SIZE} requests.`,
      },
    };
  }

  const allReadOnly = rpcPayload.every(isReadOnlyMcpRpc);
  const rawResults: Array<Record<string, unknown> | null> = allReadOnly
    ? await Promise.all(rpcPayload.map((item) => handleCliMcpRequest(item, context)))
    : await (async () => {
        const out: Array<Record<string, unknown> | null> = [];
        for (const item of rpcPayload) {
          out.push(await handleCliMcpRequest(item, context));
        }
        return out;
      })();

  const responses = rawResults.filter(
    (entry): entry is Record<string, unknown> => entry !== null,
  );
  return responses.length === 0 ? null : responses;
}
