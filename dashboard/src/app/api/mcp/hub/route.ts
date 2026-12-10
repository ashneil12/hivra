import { NextResponse, type NextRequest } from "next/server";
import { log as logger } from "@/lib/logger";
import {
  authenticateCliHubToken,
  extractCliHubToken,
  resolvePublicHubOrigin,
} from "@/lib/infrastructure/cli-auth";
import { selectHostForAgentTask, type FleetHostCandidate } from "@/lib/agents/fleet-scheduler";
import {
  DEFAULT_HOST_POLICY_SETTINGS,
  resolveHostPolicy,
  type HostPolicyRecord,
  type HostPolicyRule,
  type HostPolicySettings,
} from "@/lib/infrastructure/host-policies";
import { evaluateHostPosture } from "@/lib/infrastructure/host-posture";
import { computeHostFactsHash, renderHostReadmeMarkdown } from "@/lib/infrastructure/host-readme";
import { parseStaleServiceReport, planStaleServiceRestart } from "@/lib/infrastructure/stale-services";
import { scanActionablePackageCves, type PackageUpdateCandidate } from "@/lib/security/cve-scanner";
import {
  listLanHostNodes,
  queueLanHostCommand,
  type LanHostNodeSummary,
} from "@/lib/infrastructure/lan-hosts";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { randomUUID } from "node:crypto";
import { handleHubMcpPayload } from "@/lib/mcp/hub-mcp-server";
import { getAuditContext, runWithAuditContext } from "@/lib/security/audit-context";
import { classifyCommandRisk } from "@/lib/security/command-risk";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=mcp.hub_tool_call */

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
  "Cache-Control": "no-store",
};

const MAX_BODY_BYTES = 64 * 1024;

function findHostBySelector(hosts: readonly LanHostNodeSummary[], selector: string): LanHostNodeSummary | null {
  const needle = selector.trim().toLowerCase();
  if (!needle) return null;
  return (
    hosts.find(
      (h) =>
        h.id.toLowerCase() === needle ||
        h.nodeId.toLowerCase() === needle ||
        h.name.toLowerCase() === needle,
    ) ?? null
  );
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function DELETE() {
  return new NextResponse(null, { status: 204, headers: CORS });
}

export async function GET(request: NextRequest) {
  const origin = resolvePublicHubOrigin(request);
  return NextResponse.json(
    {
      name: "hivra-hub",
      transport: "streamable-http",
      endpoint: `${origin}/api/mcp/hub`,
      oauthProtectedResource: `${origin}/.well-known/oauth-protected-resource`,
    },
    { status: 200, headers: CORS },
  );
}

export async function POST(request: NextRequest) {
  const rl = enforceRateLimit(`mcp_hub_${getIP(request)}`, { limit: 120, windowMs: 60_000 });
  if (!rl.success) {
    return NextResponse.json({ error: "Too Many Requests" }, { status: 429, headers: CORS });
  }
  const origin = resolvePublicHubOrigin(request);
  const rawToken = extractCliHubToken(request);
  const authResult = rawToken ? await authenticateCliHubToken(rawToken) : null;

  if (!authResult) {
    return NextResponse.json(
      { error: "Unauthorized. Obtain an OAuth 2.1 bearer token via /.well-known/oauth-protected-resource." },
      {
        status: 401,
        headers: {
          ...CORS,
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
        },
      },
    );
  }

  const rawBody = await readBoundedText(request, MAX_BODY_BYTES);
  if (!rawBody.ok) {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32600, message: rawBody.error } },
      { status: rawBody.status, headers: CORS },
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody.text);
  } catch {
    return NextResponse.json(
      { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } },
      { status: 400, headers: CORS },
    );
  }

  const mcpCallId = randomUUID();
  const response = await runWithAuditContext(
    {
      via: "mcp",
      actorUserId: authResult.userId,
      tokenId: authResult.tokenId ?? null,
      mcpCallId,
    },
    () =>
      handleHubMcpPayload(payload, {
        user: {
          userId: authResult.userId,
          authMethod: "cli_token",
          scopes: authResult.scopes,
          tokenId: authResult.tokenId,
        },
        onAudit: (record) => {
          const ctx = getAuditContext();
          logger.info("mcp.hub_tool_call", {
            source: "mcp/hub",
            via: ctx?.via ?? "mcp",
            mcpCallId: ctx?.mcpCallId ?? mcpCallId,
            requestId: ctx?.requestId ?? undefined,
            actorUserId: record.actorUserId,
            tokenId: record.tokenId,
            tool: record.tool,
            allowed: record.allowed,
            reason: record.reason ?? null,
            payloadSha256: record.payloadSha256,
            durationMs: record.durationMs,
          });
        },
    executeTool: async (tool, args) => {
      if (!supabaseAdmin) throw new Error("Database unavailable.");

      switch (tool.name) {
        case "hivra_list_hosts": {
          const hosts = await listLanHostNodes(authResult.userId);
          return { hosts };
        }
        case "hivra_list_computers": {
          const { data, error } = await supabaseAdmin
            .from("hivra_agents")
            .select("id, name, status, type, computer_substrate, deployment_mode, cpu, ram, created_at")
            .eq("user_id", authResult.userId)
            .neq("status", "deleted")
            .order("created_at", { ascending: false })
            .limit(100);
          if (error) throw new Error(`Failed to list computers: ${error.message}`);
          return { computers: data ?? [] };
        }
        case "hivra_get_computer": {
          const selector = String(args.computerId || "").trim();
          const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(selector);
          const { data, error } = await supabaseAdmin
            .from("hivra_agents")
            .select("id, name, status, type, computer_substrate, deployment_mode, cpu, ram, created_at")
            .eq("user_id", authResult.userId)
            .neq("status", "deleted")
            .eq(isUuid ? "id" : "name", selector)
            .limit(1)
            .maybeSingle();
          if (error) throw new Error(`Failed to inspect computer: ${error.message}`);
          if (!data) throw new Error(`Computer not found: ${selector}`);
          return { computer: data };
        }
        case "hivra_list_fleet_models": {
          const { data, error } = await supabaseAdmin
            .from("hivra_fleet_model_accounts")
            .select("id, label, provider, host_id, key_preview, models, priority, enabled, cooldown_until, last_used_at, created_at")
            .eq("user_id", authResult.userId)
            .order("priority", { ascending: true })
            .limit(50);
          if (error) throw new Error(`Failed to list fleet models: ${error.message}`);
          return { models: data ?? [] };
        }
        case "hivra_list_fleet_secrets": {
          const { data, error } = await supabaseAdmin
            .from("hivra_fleet_secrets")
            .select("id, environment, project_slug, key_name, value_preview, last_injected_at, updated_at")
            .eq("user_id", authResult.userId)
            .order("key_name", { ascending: true })
            .limit(100);
          if (error) throw new Error(`Failed to list fleet secrets: ${error.message}`);
          return { secrets: data ?? [] };
        }
        case "hivra_host_posture": {
          const hosts = await listLanHostNodes(authResult.userId);
          const host = findHostBySelector(hosts, String(args.host || ""));
          if (!host) throw new Error(`Host not found: ${String(args.host || "")}`);
          const caps = (host.capabilities ?? {}) as Record<string, unknown>;
          const posture = evaluateHostPosture({
            lastSeenAt: host.lastSeenAt,
            sshPasswordAuthEnabled: typeof caps.sshPasswordAuthEnabled === "boolean" ? caps.sshPasswordAuthEnabled : null,
            sshRootPasswordLoginEnabled: typeof caps.sshRootPasswordLoginEnabled === "boolean" ? caps.sshRootPasswordLoginEnabled : null,
            firewallEnabled: typeof caps.firewallEnabled === "boolean" ? caps.firewallEnabled : null,
            pendingSecurityUpdates: typeof caps.pendingSecurityUpdates === "number" ? caps.pendingSecurityUpdates : null,
            autoSecurityUpdatesEnabled: typeof caps.autoSecurityUpdatesEnabled === "boolean" ? caps.autoSecurityUpdatesEnabled : null,
            rebootRequired: typeof caps.rebootRequired === "boolean" ? caps.rebootRequired : null,
          });
          return { host: { id: host.id, name: host.name, status: host.status }, posture };
        }
        case "hivra_list_host_jobs": {
          const hosts = await listLanHostNodes(authResult.userId);
          const host = findHostBySelector(hosts, String(args.host || ""));
          if (!host) throw new Error(`Host not found: ${String(args.host || "")}`);
          const { data, error } = await supabaseAdmin
            .from("hivra_host_commands")
            .select("id, kind, command, status, exit_code, created_at, started_at, completed_at")
            .eq("user_id", authResult.userId)
            .eq("host_node_id", host.id)
            .order("created_at", { ascending: false })
            .limit(50);
          if (error) throw new Error(`Failed to list host jobs: ${error.message}`);
          return { hostId: host.id, jobs: data ?? [] };
        }
        case "hivra_exec_on_host": {
          if (!authResult.scopes.includes("computers:exec") && !authResult.scopes.includes("hosts:write") && !authResult.scopes.includes("*")) {
            throw new Error("Missing required scope: computers:exec");
          }
          const hosts = await listLanHostNodes(authResult.userId);
          const host = findHostBySelector(hosts, String(args.host || ""));
          if (!host) throw new Error(`Host not found: ${String(args.host || "")}`);
          if (host.settings && (host.settings.allowAgents === false || host.settings.allowRemoteCommands === false)) {
            throw new Error("Remote agent commands are disabled by this host's policy.");
          }
          const command = String(args.command || "").trim();
          const cwd = typeof args.cwd === "string" && args.cwd.trim() ? args.cwd.trim() : undefined;
          const risk = classifyCommandRisk(command);
          if (risk.requiresApproval) {
            const ctx = getAuditContext();
            const { data: held, error: holdErr } = await supabaseAdmin
              .from("host_command_approvals")
              .insert({
                user_id: authResult.userId,
                host_node_id: host.id,
                command,
                cwd: cwd ?? null,
                risk_level: risk.level,
                risk_reasons: risk.reasons,
                state: "held",
                mcp_call_id: ctx?.mcpCallId ?? null,
                via: ctx?.via ?? "mcp",
              })
              .select("id, risk_level, state, created_at")
              .single();
            if (holdErr) throw new Error(`Failed to hold risky command for approval: ${holdErr.message}`);
            return {
              status: "held_for_approval",
              approvalId: held.id,
              riskLevel: risk.level,
              requiresConsoleUnlock: risk.requiresConsoleUnlock,
              reasons: risk.reasons,
            };
          }
          const queued = await queueLanHostCommand(
            authResult.userId,
            host.id,
            { kind: "shell", command, timeoutSeconds: 60, ...(cwd ? { cwd } : {}) },
            { isAgentCaller: true },
          );
          return { queued };
        }
        case "hivra_host_readme": {
          const hosts = await listLanHostNodes(authResult.userId);
          const host = findHostBySelector(hosts, String(args.host || ""));
          if (!host) throw new Error(`Host not found: ${String(args.host || "")}`);
          const { data: polRows, error: polErr } = await supabaseAdmin
            .from("host_policies")
            .select("id, name, is_default, position, match_rules, settings")
            .eq("user_id", authResult.userId)
            .order("position", { ascending: true });
          if (polErr) throw new Error("Failed to load host policies");
          const policies: HostPolicyRecord[] = (polRows ?? []).map((r) => ({
            id: String(r.id),
            name: String(r.name),
            isDefault: Boolean(r.is_default),
            position: typeof r.position === "number" ? r.position : 100,
            matchRules: Array.isArray(r.match_rules) ? (r.match_rules as HostPolicyRule[]) : [],
            settings: {
              ...DEFAULT_HOST_POLICY_SETTINGS,
              ...(r.settings && typeof r.settings === "object" ? (r.settings as Partial<HostPolicySettings>) : {}),
            },
          }));
          const resolved = resolveHostPolicy({ id: host.id, platform: host.platform }, policies);
          const caps = (host.capabilities ?? {}) as Record<string, unknown>;
          const gpu = caps.gpu && typeof caps.gpu === "object" ? (caps.gpu as { name?: string; vramGb?: number }) : null;
          const facts = {
            name: host.name,
            platform: host.platform || "linux",
            arch: typeof caps.arch === "string" ? caps.arch : "unknown",
            cpus: typeof caps.cpuCores === "number" ? caps.cpuCores : 1,
            memoryGb: typeof caps.memoryGb === "number" ? caps.memoryGb : 1,
            gpuName: gpu?.name ?? null,
            gpuVramGb: gpu?.vramGb ?? null,
            workspaceRoots: resolved.settings.allowedWorkspaceRoots,
            policyName: resolved.policy?.name ?? "Default",
            policy: resolved.settings,
          };
          return {
            hostId: host.id,
            factsHash: computeHostFactsHash(facts),
            markdown: renderHostReadmeMarkdown(facts),
          };
        }
        case "hivra_list_command_approvals": {
          const requestedState = typeof args.state === "string" ? args.state.trim() : "held";
          const safeState = ["held", "approved", "denied"].includes(requestedState) ? requestedState : "held";
          const { data, error } = await supabaseAdmin
            .from("host_command_approvals")
            .select("id, host_node_id, command, risk_level, risk_reasons, state, via, created_at")
            .eq("user_id", authResult.userId)
            .eq("state", safeState)
            .order("created_at", { ascending: false })
            .limit(50);
          if (error) throw new Error(`Failed to list command approvals: ${error.message}`);
          return { state: safeState, approvals: data ?? [] };
        }
        case "hivra_fleet_placement": {
          const hosts = await listLanHostNodes(authResult.userId);
          const candidates: FleetHostCandidate[] = hosts.map((h) => {
            const caps = (h.capabilities ?? {}) as Record<string, unknown>;
            const gpu = caps.gpu && typeof caps.gpu === "object" ? (caps.gpu as { vramGb?: number }) : null;
            const power = caps.powerState && typeof caps.powerState === "object"
              ? (caps.powerState as { onAcPower?: boolean | null; batteryPercent?: number | null })
              : null;
            const runtimes = Array.isArray(caps.localLlmRuntimes)
              ? (caps.localLlmRuntimes as Array<{ models?: string[] }>)
              : [];
            const loadedModels = runtimes.flatMap((rt) => (Array.isArray(rt.models) ? rt.models : []));
            return {
              id: h.id,
              name: h.name,
              online: h.status === "online",
              allowAgents: h.settings?.allowAgents !== false,
              freeMemoryGb: typeof caps.memoryGb === "number" ? caps.memoryGb : 4,
              runningAgents: 0,
              cpuPercent: 15,
              onAcPower: power?.onAcPower ?? null,
              batteryPercent: power?.batteryPercent ?? null,
              gpuVramGb: gpu?.vramGb ?? null,
              loadedModels,
            };
          });
          return selectHostForAgentTask(candidates, {
            requiredRamGb: typeof args.requiredRamGb === "number" ? args.requiredRamGb : undefined,
            requiredVramGb: typeof args.requiredVramGb === "number" ? args.requiredVramGb : undefined,
            preferredModel: typeof args.preferredModel === "string" ? args.preferredModel : undefined,
            requireQuietCpu: args.requireQuietCpu === true,
          });
        }
        case "hivra_host_security_scan": {
          const ecosystem = typeof args.ecosystem === "string" ? args.ecosystem.trim() : "";
          const rawUpdates = Array.isArray(args.packageUpdates) ? args.packageUpdates : [];
          const updates: PackageUpdateCandidate[] = rawUpdates
            .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === "object"))
            .slice(0, 500)
            .map((u) => ({
              name: String(u.name ?? "").trim(),
              installedVersion: String(u.installedVersion ?? "").trim(),
              candidateVersion: String(u.candidateVersion ?? "").trim(),
            }));
          const actionableCves = ecosystem && updates.length > 0
            ? await scanActionablePackageCves(updates, { ecosystem }).catch(() => [])
            : [];
          const parsedStale = args.staleServices ? parseStaleServiceReport(args.staleServices) : null;
          const staleServicePlan = parsedStale ? planStaleServiceRestart(parsedStale) : null;
          return { actionableCves, staleServicePlan, scannedAt: new Date().toISOString() };
        }
        default:
          throw new Error(`Unsupported tool: ${tool.name}`);
      }
    },
      }),
  );

  if (response === null) {
    return new NextResponse(null, { status: 202, headers: CORS });
  }
  return NextResponse.json(response, { status: 200, headers: CORS });
}
