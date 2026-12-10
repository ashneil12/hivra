import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { CONSOLE_LOCK_COOKIE, verifyConsoleUnlockToken } from "@/lib/security/console-lock";
import { isCertificateActive, signDaemonCsrAsync } from "@/lib/security/daemon-ca";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=infrastructure.daemon_cert */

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

async function handleGET(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const { data, error } = await supabaseAdmin
    .from("daemon_client_certificates")
    .select("id, host_node_id, serial_hex, fingerprint_sha256, not_before, not_after, revoked_at, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(100);
  if (error) { logger.warn("infrastructure.daemon_cert.list_failed", { source: "infrastructure/daemon-certs", userId, code: error.code }); return NextResponse.json({ error: "Failed to list daemon certificates." }, { status: 500 }); }

  const certificates = (data ?? []).map((c) => ({
    ...c,
    active: isCertificateActive({
      notBefore: String(c.not_before),
      notAfter: String(c.not_after),
      revokedAt: c.revoked_at ? String(c.revoked_at) : null,
    }),
  }));
  return NextResponse.json({ certificates }, { status: 200 });
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const rateLimit = enforceAuthenticatedRouteRateLimit(request, { routeKey: "daemon_certs_issue", userId, limit: 10, windowMs: 60_000 });
  if (rateLimit) return rateLimit;
  if (isLocalAuthMode()) {
    const unlockCookie = readCookieValue(request.headers.get("cookie"), CONSOLE_LOCK_COOKIE);
    if (!verifyConsoleUnlockToken({ token: unlockCookie, expectedUserId: userId }).unlocked) {
      return NextResponse.json({ error: "Console unlock required before issuing a daemon certificate.", code: "console_locked" }, { status: 403 });
    }
  }
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 32_768);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: { hostNodeId?: unknown; csrPem?: unknown; days?: unknown };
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
  const csrPem = typeof body.csrPem === "string" ? body.csrPem.trim() : "";
  const days = typeof body.days === "number" && Number.isInteger(body.days) ? body.days : 30;
  if (!UUID_PATTERN.test(hostNodeId) || !csrPem.includes("BEGIN CERTIFICATE REQUEST")) {
    return NextResponse.json({ error: "Valid hostNodeId UUID and PEM CSR are required." }, { status: 400 });
  }

  const { data: hostRow, error: hostErr } = await supabaseAdmin
    .from("hivra_host_nodes")
    .select("id")
    .eq("id", hostNodeId)
    .eq("user_id", userId)
    .neq("status", "revoked")
    .maybeSingle();
  if (hostErr) { logger.warn("infrastructure.daemon_cert.host_lookup_failed", { source: "infrastructure/daemon-certs", userId, code: hostErr.code }); return NextResponse.json({ error: "Failed to verify host node." }, { status: 500 }); }
  if (!hostRow) return NextResponse.json({ error: "Host node not found." }, { status: 404 });

  const caCertPem = process.env.HIVRA_DAEMON_CA_CERT_PEM?.trim();
  const caKeyPem = process.env.HIVRA_DAEMON_CA_KEY_PEM?.trim();
  if (!caCertPem || !caKeyPem) {
    return NextResponse.json({ error: "Daemon CA is not configured on this control plane." }, { status: 503 });
  }

  let signed;
  try {
    signed = await signDaemonCsrAsync({ caCertPem, caKeyPem, csrPem,
      subjectCn: `hivra-host-${hostNodeId}`, days });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Failed to sign daemon CSR." },
      { status: 400 },
    );
  }

  const { data, error } = await supabaseAdmin
    .from("daemon_client_certificates")
    .insert({
      user_id: userId,
      host_node_id: hostNodeId,
      serial_hex: signed.serialHex,
      fingerprint_sha256: signed.fingerprintSha256,
      not_before: signed.notBefore,
      not_after: signed.notAfter,
    })
    .select("id, host_node_id, serial_hex, fingerprint_sha256, not_before, not_after, created_at")
    .single();
  if (error) { logger.warn("infrastructure.daemon_cert.insert_failed", { source: "infrastructure/daemon-certs", userId, code: error.code }); return NextResponse.json({ error: "Failed to record issued certificate." }, { status: 500 }); }

  logger.info("infrastructure.daemon_cert.issued", {
    source: "infrastructure/daemon-certs",
    userId,
    hostNodeId,
    serialHex: signed.serialHex,
  });
  return NextResponse.json({ certPem: signed.certPem, certificate: data }, { status: 201 });
}

async function handleDELETE(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const id = request.nextUrl.searchParams.get("id")?.trim() || "";
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Valid id UUID query parameter is required." }, { status: 400 });

  const { data, error } = await supabaseAdmin
    .from("daemon_client_certificates")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", id)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .select("id, serial_hex")
    .maybeSingle();
  if (error) { logger.warn("infrastructure.daemon_cert.revoke_failed", { source: "infrastructure/daemon-certs", userId, code: error.code }); return NextResponse.json({ error: "Failed to revoke daemon certificate." }, { status: 500 }); }
  if (!data) return NextResponse.json({ error: "Active daemon certificate not found." }, { status: 404 });

  logger.info("infrastructure.daemon_cert.revoked", {
    source: "infrastructure/daemon-certs",
    userId,
    certId: id,
    serialHex: data.serial_hex,
  });
  return NextResponse.json({ ok: true }, { status: 200 });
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

export async function DELETE(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handleDELETE(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
