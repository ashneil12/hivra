import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  buildInstallGrantCommand,
  buildRevokeGrantCommand,
  isValidLoginUser,
  JIT_SSH_TTL_HOURS,
  parseSshPublicKey,
} from "@/lib/infrastructure/jit-ssh-access";
import { queueLanHostCommand } from "@/lib/infrastructure/lan-hosts";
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
/** @hivra-audit audited event=infrastructure.ssh_access */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

export async function GET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const hostNodeId = request.nextUrl.searchParams.get("hostNodeId")?.trim();
  if (hostNodeId && !UUID_PATTERN.test(hostNodeId)) {
    return NextResponse.json({ error: "Invalid hostNodeId UUID." }, { status: 400 });
  }
  let query = supabaseAdmin
    .from("host_ssh_access_grants")
    .select("id, host_node_id, login_user, key_type, fingerprint, comment, status, expires_at, revoked_at, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (hostNodeId) query = query.eq("host_node_id", hostNodeId);

  const { data, error } = await query;
  if (error) { logger.warn("infrastructure.ssh_access.list_failed", { source: "infrastructure/ssh-access", userId, code: error.code }); return NextResponse.json({ error: "Failed to list SSH access grants." }, { status: 500 }); }
  return NextResponse.json({ grants: data ?? [] }, { status: 200, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 16_384);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: { hostNodeId?: unknown; loginUser?: unknown; publicKey?: unknown; ttlHours?: unknown };
  try {
    const parsed = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as typeof body;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const hostNodeId = typeof body.hostNodeId === "string" ? body.hostNodeId.trim() : "";
  const loginUser = typeof body.loginUser === "string" ? body.loginUser.trim() : "";
  const parsedKey = typeof body.publicKey === "string" ? parseSshPublicKey(body.publicKey) : null;
  const ttlHours = typeof body.ttlHours === "number" ? body.ttlHours : 24;

  if (!UUID_PATTERN.test(hostNodeId)) return NextResponse.json({ error: "Valid hostNodeId UUID is required." }, { status: 400 });
  if (!isValidLoginUser(loginUser)) return NextResponse.json({ error: "Invalid Linux login username." }, { status: 400 });
  if (!parsedKey) return NextResponse.json({ error: "Invalid OpenSSH public key." }, { status: 400 });
  if (!JIT_SSH_TTL_HOURS.includes(ttlHours as (typeof JIT_SSH_TTL_HOURS)[number])) {
    return NextResponse.json({ error: `ttlHours must be one of: ${JIT_SSH_TTL_HOURS.join(", ")}.` }, { status: 400 });
  }

  const { data: hostRow, error: hostErr } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id")
    .eq("id", hostNodeId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();
  if (hostErr) { logger.warn("infrastructure.ssh_access.host_lookup_failed", { source: "infrastructure/ssh-access", userId, code: hostErr.code }); return NextResponse.json({ error: "Failed to verify host node." }, { status: 500 }); }
  if (!hostRow) return NextResponse.json({ error: "Host node not found." }, { status: 404 });

  const expiresAt = new Date(Date.now() + ttlHours * 3600 * 1000).toISOString();
  const { data, error } = await supabaseAdmin
    .from("host_ssh_access_grants")
    .insert({
      user_id: userId,
      host_node_id: hostNodeId,
      login_user: loginUser,
      key_type: parsedKey.type,
      public_key: `${parsedKey.type} ${parsedKey.keyBody}`,
      fingerprint: parsedKey.fingerprint,
      comment: parsedKey.comment,
      status: "active",
      expires_at: expiresAt,
    })
    .select("id, host_node_id, login_user, key_type, fingerprint, status, expires_at, created_at")
    .single();

  if (error) { logger.warn("infrastructure.ssh_access.create_failed", { source: "infrastructure/ssh-access", userId, code: error.code }); return NextResponse.json({ error: "Failed to create SSH access grant." }, { status: 500 }); }

  let queuedCommandId: string | null = null;
  let queueWarning: string | null = null;
  try {
    const installCmd = buildInstallGrantCommand({
      id: String(data.id),
      loginUser,
      keyType: parsedKey.type,
      keyBody: parsedKey.keyBody,
    });
    const queued = await queueLanHostCommand(
      userId,
      hostNodeId,
      { kind: "shell", command: installCmd, timeoutSeconds: 60 },
      { isAgentCaller: false },
    );
    queuedCommandId = queued.id;
  } catch (err) {
    logger.warn("infrastructure.ssh_access.install_dispatch_failed", {
      source: "infrastructure/ssh-access",
      userId,
      grantId: data.id,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    queueWarning = "Could not dispatch SSH key to host.";
  }

  logger.info("infrastructure.ssh_access.grant", {
    source: "infrastructure/ssh-access",
    userId,
    hostNodeId,
    grantId: data.id,
    ttlHours,
    queuedCommandId,
  });
  return NextResponse.json({ grant: data, queuedCommandId, ...(queueWarning ? { queueWarning } : {}) }, { status: 201, headers: { "Cache-Control": "no-store" } });
}

export async function DELETE(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const id = request.nextUrl.searchParams.get("id")?.trim() || "";
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Valid id UUID query parameter is required." }, { status: 400 });

  const { data, error } = await supabaseAdmin
    .from("host_ssh_access_grants")
    .update({ status: "revoked", revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", userId)
    .eq("status", "active")
    .select("id, host_node_id, login_user")
    .maybeSingle();

  if (error) { logger.warn("infrastructure.ssh_access.revoke_failed", { source: "infrastructure/ssh-access", userId, code: error.code }); return NextResponse.json({ error: "Failed to revoke SSH access grant." }, { status: 500 }); }
  if (!data) return NextResponse.json({ error: "Active SSH access grant not found." }, { status: 404 });

  let queuedCommandId: string | null = null;
  try {
    const revokeCmd = buildRevokeGrantCommand(String(data.id), String(data.login_user));
    const queued = await queueLanHostCommand(
      userId,
      String(data.host_node_id),
      { kind: "shell", command: revokeCmd, timeoutSeconds: 60 },
      { isAgentCaller: false },
    );
    queuedCommandId = queued.id;
  } catch (queueErr) {
    const { error: rollbackErr } = await supabaseAdmin
      .from("host_ssh_access_grants")
      .update({ status: "active", revoked_at: null })
      .eq("id", id)
      .eq("user_id", userId)
      .eq("status", "revoked");
    if (rollbackErr) {
      logger.error("infrastructure.ssh_access.revoke_rollback_failed", rollbackErr, {
        source: "infrastructure/ssh-access", userId, grantId: id, failureType: "ssh_revoke_rollback_failed",
      });
    }
    logger.warn("infrastructure.ssh_access.revoke_dispatch_failed", {
      source: "infrastructure/ssh-access", userId, grantId: id,
      errorMessage: queueErr instanceof Error ? queueErr.message : String(queueErr),
    });
    return NextResponse.json({ error: "Failed to queue SSH key revocation on host; grant remains active for retry." }, { status: 502 });
  }

  logger.info("infrastructure.ssh_access.revoke", {
    source: "infrastructure/ssh-access",
    userId,
    grantId: id,
    queuedCommandId,
  });
  return NextResponse.json({ ok: true, queuedCommandId }, { status: 200, headers: { "Cache-Control": "no-store" } });
}
