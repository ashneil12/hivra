import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  buildFixEvidencePacket,
  sanitizeProposedFixActions,
  transitionFixProposal,
  type FixProposalState,
  type ProposedFixAction,
} from "@/lib/infrastructure/fix-diagnoser";
import { queueLanHostCommand } from "@/lib/infrastructure/lan-hosts";
import { SYSTEMD_UNIT_PATTERN } from "@/lib/infrastructure/stale-services";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=infrastructure.fix_proposal */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATES = new Set<FixProposalState>([
  "needs_approval",
  "running",
  "fixed",
  "failed",
  "declined",
  "nothing_to_do",
]);

async function resolveUserId(request: NextRequest): Promise<string | null> {
  if (isLocalAuthMode()) {
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    return claims?.sub ?? null;
  }
  const session = await auth();
  return session.userId ?? null;
}

function actionToShellCommand(step: ProposedFixAction): string | null {
  if (step.type === "restart_service" && step.service && SYSTEMD_UNIT_PATTERN.test(step.service)) {
    return `systemctl restart '${step.service}'`;
  }
  if (step.type === "reload_service" && step.service && SYSTEMD_UNIT_PATTERN.test(step.service)) {
    return `systemctl reload '${step.service}'`;
  }
  if (step.type === "run_healthcheck") {
    return "uptime && df -h /";
  }
  return null;
}

async function handleGET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const state = request.nextUrl.searchParams.get("state")?.trim();
  if (state && !VALID_STATES.has(state as FixProposalState)) {
    return NextResponse.json({ error: "Invalid proposal state filter." }, { status: 400 });
  }

  let query = supabaseAdmin
    .from("agent_fix_proposals")
    .select("id, host_node_id, title, cause, explanation, confidence, actions, state, results, decided_by, decided_at, created_at, finished_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(50);
  if (state) query = query.eq("state", state);

  const { data, error } = await query;
  if (error) { logger.warn("infrastructure.fix_proposal.list_failed", { source: "infrastructure/fix-proposals", userId, code: error.code }); return NextResponse.json({ error: "Failed to list fix proposals." }, { status: 500 }); }
  return NextResponse.json({ proposals: data ?? [] }, { status: 200 });
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 65_536);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const action = typeof body.action === "string" ? body.action.trim() : "create";

  if (action === "create") {
    const hostNodeId = typeof body.hostNodeId === "string" ? body.hostNodeId.trim() : "";
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 160) : "";
    if (!UUID_PATTERN.test(hostNodeId) || !title) {
      return NextResponse.json({ error: "Valid hostNodeId UUID and title are required." }, { status: 400 });
    }

    const { data: hostRow, error: hostErr } = await supabaseAdmin
      .from("hivra_host_nodes")
      .select("id, name")
      .eq("id", hostNodeId)
      .eq("user_id", userId)
      .neq("status", "revoked")
      .maybeSingle();
    if (hostErr) { logger.warn("infrastructure.fix_proposal.host_lookup_failed", { source: "infrastructure/fix-proposals", userId, code: hostErr.code }); return NextResponse.json({ error: "Failed to verify host node." }, { status: 500 }); }
    if (!hostRow) return NextResponse.json({ error: "Host node not found." }, { status: 404 });

    const managedServices = Array.isArray(body.managedServices)
      ? body.managedServices.filter((s): s is string => typeof s === "string")
      : [];
    const recentLogs = Array.isArray(body.recentLogs)
      ? body.recentLogs.filter((l): l is string => typeof l === "string")
      : [];
    const evidence = buildFixEvidencePacket({
      hostName: String(hostRow.name || hostNodeId),
      managedServices,
      recentLogs,
      failedJobs: [],
      operatorNote: typeof body.operatorNote === "string" ? body.operatorNote : null,
    });
    const steps = sanitizeProposedFixActions(body.steps, managedServices);
    const confidence = body.confidence === "high" || body.confidence === "medium" ? body.confidence : "low";
    const initialState: FixProposalState = steps.length === 0 ? "nothing_to_do" : "needs_approval";

    const { data, error } = await supabaseAdmin
      .from("agent_fix_proposals")
      .insert({
        user_id: userId,
        host_node_id: hostNodeId,
        title,
        cause: typeof body.cause === "string" ? body.cause.trim().slice(0, 600) : null,
        explanation: typeof body.explanation === "string" ? body.explanation.trim().slice(0, 4000) : null,
        confidence,
        evidence,
        actions: steps,
        state: initialState,
        finished_at: initialState === "nothing_to_do" ? new Date().toISOString() : null,
      })
      .select("id, host_node_id, title, confidence, actions, state, created_at")
      .single();
    if (error) { logger.warn("infrastructure.fix_proposal.create_failed", { source: "infrastructure/fix-proposals", userId, code: error.code }); return NextResponse.json({ error: "Failed to create fix proposal." }, { status: 500 }); }

    logger.info("infrastructure.fix_proposal.created", {
      source: "infrastructure/fix-proposals",
      userId,
      proposalId: data.id,
      state: initialState,
    });
    return NextResponse.json({ proposal: data }, { status: 201 });
  }

  if (action === "approve" || action === "decline") {
    const proposalId = typeof body.proposalId === "string" ? body.proposalId.trim() : "";
    if (!UUID_PATTERN.test(proposalId)) {
      return NextResponse.json({ error: "Valid proposalId UUID is required." }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("agent_fix_proposals")
      .select("id, host_node_id, actions, state")
      .eq("id", proposalId)
      .eq("user_id", userId)
      .maybeSingle();
    if (fetchErr) { logger.warn("infrastructure.fix_proposal.fetch_failed", { source: "infrastructure/fix-proposals", userId, code: fetchErr.code }); return NextResponse.json({ error: "Failed to load fix proposal." }, { status: 500 }); }
    if (!existing) return NextResponse.json({ error: "Fix proposal not found." }, { status: 404 });

    const transition = transitionFixProposal(existing.state as FixProposalState, action);
    if (!transition.ok) return NextResponse.json({ error: transition.error }, { status: 409 });

    const nowIso = new Date().toISOString();
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("agent_fix_proposals")
      .update({
        state: transition.nextState,
        decided_by: userId,
        decided_at: nowIso,
        ...(transition.nextState === "declined" ? { finished_at: nowIso } : {}),
      })
      .eq("id", proposalId)
      .eq("user_id", userId)
      .eq("state", "needs_approval")
      .select("id, state, decided_by, decided_at")
      .maybeSingle();
    if (updateErr) { logger.warn("infrastructure.fix_proposal.update_failed", { source: "infrastructure/fix-proposals", userId, code: updateErr.code }); return NextResponse.json({ error: "Failed to update fix proposal." }, { status: 500 }); }
    if (!updated) return NextResponse.json({ error: "Fix proposal was already decided concurrently." }, { status: 409 });

    let queuedCommandId: string | null = null;
    if (action === "approve" && Array.isArray(existing.actions) && existing.actions.length > 0) {
      const firstCmd = actionToShellCommand(existing.actions[0] as ProposedFixAction);
      if (firstCmd) {
        try {
          const queued = await queueLanHostCommand(
            userId,
            String(existing.host_node_id),
            { kind: "shell", command: firstCmd, timeoutSeconds: 60 },
            { isAgentCaller: false },
          );
          queuedCommandId = queued.id;
        } catch (queueErr) {
          await supabaseAdmin
            .from("agent_fix_proposals")
            .update({ state: "needs_approval", decided_by: null, decided_at: null })
            .eq("id", proposalId)
            .eq("user_id", userId)
            .eq("state", transition.nextState);
          logger.warn("infrastructure.fix_proposal.queue_failed", {
            source: "infrastructure/fix-proposals", userId, proposalId,
            errorMessage: queueErr instanceof Error ? queueErr.message : String(queueErr),
          });
          return NextResponse.json({ error: "Failed to dispatch fix proposal command to host; reverted to needs_approval." }, { status: 502 });
        }
      }
    }

    logger.info(`infrastructure.fix_proposal.${action}`, {
      source: "infrastructure/fix-proposals",
      userId,
      proposalId,
      queuedCommandId,
    });
    return NextResponse.json({ proposal: updated, queuedCommandId }, { status: 200 });
  }

  return NextResponse.json({ error: "action must be create, approve, or decline." }, { status: 400 });
}

export async function GET(request: NextRequest) {
  const res = await handleGET(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
