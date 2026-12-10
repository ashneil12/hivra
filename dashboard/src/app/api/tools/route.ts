// Tools v2 — the CROSS-AGENT tools surface API.
//
// GET  /api/tools  -> the full catalog + every agent the user can install onto
//                     (both lanes) + which tools each CLI agent already carries.
// POST /api/tools  -> { toolId, env?, targets: string[] (target uids), op? }
//                     fan an install/uninstall out over the chosen agents.
//
// This is the surface behind /dashboard/tools. Per-agent routes
// (/api/hivra/agents/[id]/tools) stay as-is for the in-agent picker.

export const runtime = "nodejs";
export const maxDuration = 120;
export const dynamic = "force-dynamic";

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import {
  describeHivraAgentExecutionContextError,
  resolveHivraAgentExecutionContext,
} from "@/lib/hivra/agent-execution-context";
import { catalogToolsUnavailableReason } from "@/lib/hivra/catalog-tool-availability";
import {
  installToolsOnBox,
  uninstallToolFromBox,
  listInstallableToolMeta,
  resolveToolMcpSpec,
} from "@/lib/hivra/tool-install";
import { listToolTargets, type ToolTarget } from "@/lib/hivra/tool-targets";
import { applyToolsToHermesInstance } from "@/lib/hivra/hermes-tool-apply";
import { buildHermesConfigWithTools, readInstalledHermesToolEntries, type HermesToolServerEntry } from "@/lib/hivra/hermes-tool-config";
import { getToolById } from "@/data/curated-tools";
import { logHivraAgentEvent } from "@/lib/hivra/agent-events";
import { RATE_LIMIT_PRESETS, enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { log } from "@/lib/logger";

/** Max simultaneous per-target host operations in the POST fan-out. */
const FANOUT_CONCURRENCY = 5;

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);

    const targets = await listToolTargets(userId);
    // The union catalog: claude sees everything (incl. hosted http tools), so use
    // it as the superset and let each target's lane decide installability.
    const tools = listInstallableToolMeta("claude");
    return apiSuccess({ tools, targets });
  } catch (err) {
    return handleApiError(err);
  }
}

/**
 * Resolve the exact owner-bound host environment for one CLI target, the same
 * way /api/hivra/agents/[id]/tools does. Never the ambient managed-fleet env: a
 * self-managed or provider target must not be routed through Hivra's hosts.
 */
async function cliTargetEnv(
  userId: string,
  agent: Record<string, unknown>,
): Promise<{ authority: Awaited<ReturnType<typeof resolveHivraAgentExecutionContext>> } | { error: string }> {
  const blocked = catalogToolsUnavailableReason(agent.computer_substrate);
  if (blocked) return { error: blocked };
  try {
    return { authority: await resolveHivraAgentExecutionContext(userId, agent) };
  } catch (contextError) {
    const safeError = describeHivraAgentExecutionContextError(contextError);
    if (!safeError) {
      log.error("tools fan-out could not resolve agent host", contextError, {
        source: "api/tools",
        failureType: "tools_fanout_context_failed",
        userId,
        agentId: String(agent.id),
      });
    }
    return { error: safeError?.message ?? "Hivra couldn't reach this agent's host. Try again." };
  }
}

/**
 * Host-script failures carry host routing and shell detail that belongs in logs,
 * not on the Tools page. Keep the raw text server-side and show plain copy.
 */
function toolHostFailure(params: {
  userId: string;
  agentId: string;
  op: "install" | "uninstall";
  error: string;
}): string {
  log.warn("tools fan-out host operation failed", {
    source: "api/tools",
    failureType: "tools_fanout_host_failed",
    userId: params.userId,
    agentId: params.agentId,
    op: params.op,
    errorMessage: params.error.slice(0, 500),
  });
  return params.op === "install"
    ? "Couldn't install the tool on this agent. Check that it's running, then try again."
    : "Couldn't remove the tool from this agent. Check that it's running, then try again.";
}

/** Desired Hermes entry set = what's installed now, plus/minus this tool. */
async function reconcileHermesTarget(params: {
  userId: string;
  target: ToolTarget;
  toolId: string;
  env: Record<string, string>;
  remove: boolean;
}): Promise<{ ok: boolean; error?: string }> {
  if (!supabaseAdmin) return { ok: false, error: "Database not configured" };
  const { data: instance, error: instanceError } = await supabaseAdmin
    .from("hermes_instances")
    .select("*")
    .eq("id", params.target.id)
    .eq("user_id", params.userId)
    .neq("status", "deleted")
    .single();
  if (instanceError) return { ok: false, error: "Could not load instance" };
  if (!instance) return { ok: false, error: "Instance not found" };

  // Desired set = every currently-installed hivra_ tool, plus/minus this one.
  // entries must be COMPLETE: buildHermesConfigWithTools strips all managed
  // keys before writing, so any tool missing here is silently uninstalled.
  // Kept tools pass through verbatim from the stored config — their env was
  // resolved at install time and this request only carries env for `tool`.
  // The tool itself is re-resolved from the catalog so re-install can update it.
  const stored = new Map(
    readInstalledHermesToolEntries(
      (instance.config as Record<string, unknown>) || {},
    ).map((e) => [e.name, e]),
  );
  const tool = getToolById(params.toolId);
  if (!tool) return { ok: false, error: "Unknown tool" };
  const keep = new Set(stored.keys());
  if (params.remove) keep.delete(tool.mcp.name);
  else keep.add(tool.mcp.name);

  const entries: HermesToolServerEntry[] = [];
  for (const name of keep) {
    if (name !== tool.mcp.name) {
      const existing = stored.get(name);
      if (existing) entries.push(existing);
      continue;
    }
    if (params.remove) continue;
    const resolved = resolveToolMcpSpec({ id: tool.id, env: params.env }, "claude");
    if ("skip" in resolved) return { ok: false, error: `cannot resolve tool: ${resolved.skip}` };
    entries.push({
      name: resolved.spec.name,
      url: resolved.spec.url,
      headers: resolved.spec.headers,
      command: resolved.spec.command,
      args: resolved.spec.args,
      env: resolved.spec.env,
    });
  }

  try {
    const res = await applyToolsToHermesInstance({
      instanceId: params.target.id,
      userId: params.userId,
      instance: instance as never,
      entries,
    });
    if (!res.applied) return { ok: false, error: res.reason || "not applied" };
    const nextConfig = buildHermesConfigWithTools({
      config: ((instance.config as Record<string, unknown>) || {}),
      entries,
    });
    const tbl = supabaseAdmin.from("hermes_instances") as unknown as {
      update?: (patch: Record<string, unknown>) => { eq: (k: string, v: string) => { eq: (k: string, v: string) => Promise<{ error?: unknown }> } };
    };
    if (typeof tbl.update === "function") {
      await tbl
        .update({ config: nextConfig, updated_at: new Date().toISOString() })
        .eq("id", params.target.id)
        .eq("user_id", params.userId);
    }
    return { ok: true };
  } catch (e) {
    return {
      ok: false,
      error: toolHostFailure({
        userId: params.userId,
        agentId: params.target.id,
        op: params.remove ? "uninstall" : "install",
        error: e instanceof Error ? e.message : String(e),
      }),
    };
  }
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);

    const rateLimitError = enforceAuthenticatedRouteRateLimit(req, {
      routeKey: "tools_fanout_post",
      userId,
      ...RATE_LIMIT_PRESETS.settingsWrite,
    });
    if (rateLimitError) return rateLimitError;

    const rawBody = await req.json().catch(() => null);
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return apiError("Invalid JSON body", 400);
    }
    const body = rawBody as Record<string, unknown>;
    const toolId = typeof body.toolId === "string" ? body.toolId.trim() : "";
    if (!toolId) return apiError("toolId is required", 400);
    if (!getToolById(toolId)) return apiError("Unknown tool", 404);
    const remove = body.op === "uninstall";

    const rawTargets = Array.isArray(body.targets) ? body.targets : [];
    const wanted = rawTargets.filter((t): t is string => typeof t === "string" && t.trim().length > 0);
    if (wanted.length === 0) return apiError("targets must be a non-empty array", 400);
    if (wanted.length > 25) return apiError("Too many targets in one call", 400);

    const env: Record<string, string> = {};
    if (body.env && typeof body.env === "object") {
      for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
        if (typeof v === "string") env[k] = v;
      }
    }

    const all = await listToolTargets(userId);
    const byUid = new Map(all.map((t) => [t.uid, t]));

    // Each instance is reconciled once per call. A repeated uid would run two
    // read-modify-write reconciles of the same config at once, and one write
    // would overwrite the other; its repeats reuse the one result below.
    const unique = Array.from(new Set(wanted));

    // CLI-lane agent rows only need the ids we actually target — one .in()
    // query instead of a round-trip per target inside the pool.
    const queue = unique.map((uid) => ({ uid, target: byUid.get(uid) }));
    const cliIds = queue
      .filter((q) => q.target?.lane === "cli" && q.target.installable)
      .map((q) => String(q.target!.id));
    const agents = new Map<string, Record<string, unknown>>();
    if (cliIds.length) {
      const { data: agentRows, error: agentsError } = await supabaseAdmin
        .from("hivra_agents")
        .select("*")
        .in("id", cliIds)
        .eq("user_id", userId)
        .neq("status", "deleted");
      if (agentsError) {
        return apiError("Failed to load target agents", 500);
      }
      for (const row of agentRows || []) {
        const a = row as Record<string, unknown>;
        agents.set(String(a.id), a);
      }
    }

    // Each target does its own host work (config reconcile or SSH install);
    // bounded fan-out keeps a 25-target call from running 25 serial round
    // trips while staying gentle on the fleet. results[] stays request-ordered.
    const results: ({ uid: string; ok: boolean; error?: string } | undefined)[] =
      new Array(queue.length);
    const runTarget = async (i: number) => {
      const { uid, target } = queue[i];
      if (!target) {
        results[i] = { uid, ok: false, error: "not found" };
        return;
      }
      if (!target.installable) {
        results[i] = { uid, ok: false, error: target.blockedMessage || target.blockedReason || "not installable" };
        return;
      }

      if (target.lane === "hermes") {
        const r = await reconcileHermesTarget({ userId, target, toolId, env, remove });
        results[i] = { uid, ...r };
        return;
      }

      // CLI lane — reuse the proven per-box installer.
      const agent = agents.get(String(target.id));
      if (!agent) {
        results[i] = { uid, ok: false, error: "agent not found" };
        return;
      }
      const resolved = await cliTargetEnv(userId, agent);
      if ("error" in resolved) {
        results[i] = { uid, ok: false, error: resolved.error };
        return;
      }
      const box = {
        id: String(agent.id),
        type: (agent.type as string | null) ?? null,
        ip: (agent.ip as string | null) ?? null,
        vmid: (agent.vmid as number | null) ?? null,
      };
      if (remove) {
        const r = await uninstallToolFromBox(box, toolId, resolved.authority);
        results[i] = {
          uid,
          ok: r.ok,
          error: r.ok ? undefined : toolHostFailure({ userId, agentId: box.id, op: "uninstall", error: r.error || "" }),
        };
      } else {
        const r = await installToolsOnBox(box, [{ id: toolId, env }], resolved.authority);
        const skipped = r.skipped.find((s) => s.id === toolId);
        results[i] = {
          uid,
          ok: r.ok && r.installed.includes(toolId),
          error: r.error
            ? toolHostFailure({ userId, agentId: box.id, op: "install", error: r.error })
            : skipped ? skipped.reason : undefined,
        };
      }
    };
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(FANOUT_CONCURRENCY, queue.length) }, async () => {
        for (;;) {
          const i = cursor++;
          if (i >= queue.length) return;
          await runTarget(i);
        }
      }),
    );

    // Request-ordered, one entry per requested uid (repeats share a result).
    const ordered = wanted.map((uid) => {
      const i = unique.indexOf(uid);
      return results[i] ?? { uid, ok: false, error: "not completed" };
    });
    const okCount = ordered.filter((r) => r.ok).length;
    await logHivraAgentEvent({
      userId,
      event: remove ? "tools_uninstalled" : "tools_installed",
      detail: { id: toolId, targets: wanted.length, ok: okCount, results: ordered },
    });

    return apiSuccess({ toolId, op: remove ? "uninstall" : "install", results: ordered, ok: okCount });
  } catch (err) {
    return handleApiError(err);
  }
}
