import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { queueLanHostCommand } from "@/lib/infrastructure/lan-hosts";
import { planPreActionCheckpoint, type SnapshotDriver } from "@/lib/infrastructure/snapshot-rewind";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { getAuditContext } from "@/lib/security/audit-context";
import { classifyCommandRisk } from "@/lib/security/command-risk";
import { CONSOLE_LOCK_COOKIE, verifyConsoleUnlockToken } from "@/lib/security/console-lock";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=infrastructure.command_approval */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATES = new Set(["held", "approved", "denied"]);
const VALID_SNAPSHOT_DRIVERS = new Set<SnapshotDriver>(["proxmox", "zfs", "apfs", "git"]);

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

async function handleGET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const state = request.nextUrl.searchParams.get("state")?.trim() || "held";
  if (!VALID_STATES.has(state)) {
    return NextResponse.json({ error: "state must be held, approved, or denied." }, { status: 400 });
  }
  const { data, error } = await supabaseAdmin
    .from("host_command_approvals")
    .select("id, host_node_id, command, cwd, risk_level, risk_reasons, state, snapshot_ref, decided_by, decided_at, mcp_call_id, via, created_at")
    .eq("user_id", userId)
    .eq("state", state)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) return NextResponse.json({ error: "Failed to load command approvals." }, { status: 500 });
  return NextResponse.json({ approvals: data ?? [] }, { status: 200 });
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 32_768);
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

  const action = typeof body.action === "string" ? body.action.trim() : "hold";

  if (action === "hold") {
    const hostNodeId = typeof body.hostNodeId === "string" ? body.hostNodeId.trim() : "";
    const command = typeof body.command === "string" ? body.command.trim() : "";
    const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : null;
    if (!UUID_PATTERN.test(hostNodeId) || !command) {
      return NextResponse.json({ error: "Valid hostNodeId UUID and command are required." }, { status: 400 });
    }

    const { data: hostRow, error: hostErr } = await supabaseAdmin
      .from("hivra_host_nodes")
      .select("id")
      .eq("id", hostNodeId)
      .eq("user_id", userId)
      .neq("status", "revoked")
      .maybeSingle();
    if (hostErr) return NextResponse.json({ error: "Failed to look up host node." }, { status: 500 });
    if (!hostRow) return NextResponse.json({ error: "Host node not found." }, { status: 404 });

    const risk = classifyCommandRisk(command);
    let snapshotRef: Record<string, unknown> | null = null;
    if (body.snapshotDriver !== undefined && body.snapshotDriver !== null && body.snapshotDriver !== "") {
      const driverRaw = typeof body.snapshotDriver === "string" ? body.snapshotDriver.trim() : "";
      const targetRaw = typeof body.snapshotTarget === "string" ? body.snapshotTarget.trim() : "";
      if (!VALID_SNAPSHOT_DRIVERS.has(driverRaw as SnapshotDriver) || !targetRaw) {
        return NextResponse.json(
          { error: "snapshotDriver must be one of proxmox, zfs, apfs, git with a non-empty snapshotTarget." },
          { status: 400 },
        );
      }
      try {
        const plan = planPreActionCheckpoint(driverRaw as SnapshotDriver, targetRaw);
        snapshotRef = {
          driver: plan.driver,
          targetId: targetRaw,
          checkpointName: plan.checkpointName,
          createCommand: plan.createCommand,
          rewindCommand: plan.rewindCommand,
        };
      } catch (err) {
        return NextResponse.json(
          { error: err instanceof Error ? err.message : "Invalid snapshot target." },
          { status: 400 },
        );
      }
    }

    const auditCtx = getAuditContext();
    const { data, error } = await supabaseAdmin
      .from("host_command_approvals")
      .insert({
        user_id: userId,
        host_node_id: hostNodeId,
        command,
        cwd,
        risk_level: risk.level,
        risk_reasons: risk.reasons,
        state: "held",
        snapshot_ref: snapshotRef,
        mcp_call_id: auditCtx?.mcpCallId ?? null,
        via: auditCtx?.via ?? "web",
      })
      .select("id, host_node_id, risk_level, risk_reasons, state, snapshot_ref, created_at")
      .single();

    if (error) { logger.warn("infrastructure.command_approval.hold_failed", { source: "infrastructure/command-approvals", userId, code: error.code }); return NextResponse.json({ error: "Failed to hold command for approval." }, { status: 500 }); }
    logger.info("infrastructure.command_approval.held", {
      source: "infrastructure/command-approvals",
      userId,
      approvalId: data.id,
      riskLevel: risk.level,
    });
    return NextResponse.json({ approval: data, risk }, { status: 201 });
  }

  if (action === "approve" || action === "deny") {
    const approvalId = typeof body.approvalId === "string" ? body.approvalId.trim() : "";
    if (!UUID_PATTERN.test(approvalId)) {
      return NextResponse.json({ error: "Valid approvalId UUID is required." }, { status: 400 });
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("host_command_approvals")
      .select("id, host_node_id, command, cwd, risk_level, state, snapshot_ref")
      .eq("id", approvalId)
      .eq("user_id", userId)
      .maybeSingle();

    if (fetchErr) { logger.warn("infrastructure.command_approval.fetch_failed", { source: "infrastructure/command-approvals", userId, code: fetchErr.code }); return NextResponse.json({ error: "Failed to load approval request." }, { status: 500 }); }
    if (!existing) return NextResponse.json({ error: "Approval request not found." }, { status: 404 });
    if (existing.state !== "held") {
      return NextResponse.json({ error: `Command approval is already ${existing.state}.` }, { status: 409 });
    }

    if (action === "approve" && existing.risk_level === "critical" && isLocalAuthMode()) {
      const unlockCookie = readCookieValue(request.headers.get("cookie"), CONSOLE_LOCK_COOKIE);
      const unlock = verifyConsoleUnlockToken({ token: unlockCookie, expectedUserId: userId });
      if (!unlock.unlocked) {
        return NextResponse.json(
          { error: "Console unlock required before approving a critical command.", code: "console_locked" },
          { status: 403 },
        );
      }
    }

    const nextState = action === "approve" ? "approved" : "denied";
    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("host_command_approvals")
      .update({
        state: nextState,
        decided_by: userId,
        decided_at: new Date().toISOString(),
      })
      .eq("id", approvalId)
      .eq("user_id", userId)
      .eq("state", "held")
      .select("id, state, decided_by, decided_at")
      .maybeSingle();

    if (updateErr) { logger.warn("infrastructure.command_approval.update_failed", { source: "infrastructure/command-approvals", userId, code: updateErr.code }); return NextResponse.json({ error: "Failed to update approval request." }, { status: 500 }); }
    if (!updated) return NextResponse.json({ error: "Approval was already decided concurrently." }, { status: 409 });

    let queuedCommand: { id: string } | null = null;
    if (action === "approve") {
      try {
        const queued = await queueLanHostCommand(
          userId,
          String(existing.host_node_id),
          {
            kind: "shell",
            command: String(existing.command),
            timeoutSeconds: 60,
            ...(existing.cwd ? { cwd: String(existing.cwd) } : {}),
          },
          { isAgentCaller: false },
        );
        queuedCommand = { id: queued.id };
      } catch (queueErr) {
        await supabaseAdmin
          .from("host_command_approvals")
          .update({ state: "held", decided_by: null, decided_at: null })
          .eq("id", approvalId)
          .eq("user_id", userId)
          .eq("state", "approved");
        logger.warn("infrastructure.command_approval.queue_failed", {
          source: "infrastructure/command-approvals", userId, approvalId,
          errorMessage: queueErr instanceof Error ? queueErr.message : String(queueErr),
        });
        return NextResponse.json({ error: "Failed to dispatch approved command to host; approval reverted to held." }, { status: 502 });
      }
    }

    logger.info(`infrastructure.command_approval.${nextState}`, {
      source: "infrastructure/command-approvals",
      userId,
      approvalId,
      queuedCommandId: queuedCommand?.id ?? null,
    });
    return NextResponse.json({ approval: updated, ...(queuedCommand ? { queuedCommand } : {}) }, { status: 200 });
  }

  return NextResponse.json({ error: "action must be hold, approve, or deny." }, { status: 400 });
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
