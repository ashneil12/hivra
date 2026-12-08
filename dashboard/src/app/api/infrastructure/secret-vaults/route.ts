import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { auth } from "@clerk/nextjs/server";
import { encryptSecret } from "@/lib/crypto";
import { OpenBaoClient } from "@/lib/infrastructure/openbao-client";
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
/** @hivra-audit audited event=infrastructure.secret_vault */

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

  const { data, error } = await supabaseAdmin
    .from("external_secret_vaults")
    .select("id, provider, name, base_url, namespace, auth_mount, kv_mount, status, last_verified_at, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(25);
  if (error) { logger.warn("infrastructure.secret_vault.list_failed", { source: "infrastructure/secret-vaults", userId, code: error.code }); return NextResponse.json({ error: "Failed to list secret vaults." }, { status: 500 }); }
  return NextResponse.json({ vaults: data ?? [] }, { status: 200, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const rateLimit = enforceAuthenticatedRouteRateLimit(request, { routeKey: "secret_vaults_create", userId, limit: 15, windowMs: 60_000 });
  if (rateLimit) return rateLimit;
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const raw = await readBoundedText(request, 16_384);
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

  const name = typeof body.name === "string" ? body.name.trim().slice(0, 80) : "";
  const baseUrl = typeof body.baseUrl === "string" ? body.baseUrl.trim() : "";
  const roleId = typeof body.roleId === "string" ? body.roleId.trim() : "";
  const secretId = typeof body.secretId === "string" ? body.secretId.trim() : "";
  const namespace = typeof body.namespace === "string" && body.namespace.trim() ? body.namespace.trim().slice(0, 120) : null;
  const authMount = typeof body.authMount === "string" && body.authMount.trim() ? body.authMount.trim().slice(0, 64) : "approle";
  const kvMount = typeof body.kvMount === "string" && body.kvMount.trim() ? body.kvMount.trim().slice(0, 64) : "secret";

  if (!name || !baseUrl || !roleId || !secretId) {
    return NextResponse.json({ error: "name, baseUrl, roleId, and secretId are required." }, { status: 400 });
  }

  let client: OpenBaoClient;
  try {
    client = new OpenBaoClient({
      baseUrl,
      namespace: namespace ?? undefined,
      allowPrivateNetwork: false,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Invalid OpenBao vault URL." },
      { status: 400 },
    );
  }

  let verifiedAt: string | null = null;
  if (body.verify !== false) {
    try {
      await client.loginAppRole(roleId, secretId, authMount);
      verifiedAt = new Date().toISOString();
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : "OpenBao AppRole verification failed." },
        { status: 400 },
      );
    }
  }

  const encryptedCredentials = encryptSecret(JSON.stringify({ roleId, secretId }));
  const { data, error } = await supabaseAdmin
    .from("external_secret_vaults")
    .insert({
      user_id: userId,
      provider: "openbao",
      name,
      base_url: baseUrl,
      namespace,
      auth_mount: authMount,
      kv_mount: kvMount,
      encrypted_credentials: encryptedCredentials,
      status: verifiedAt ? "connected" : "unverified",
      last_verified_at: verifiedAt,
    })
    .select("id, provider, name, base_url, namespace, auth_mount, kv_mount, status, last_verified_at, created_at")
    .single();
  if (error) { logger.warn("infrastructure.secret_vault.create_failed", { source: "infrastructure/secret-vaults", userId, code: error.code }); return NextResponse.json({ error: "Failed to save secret vault." }, { status: 500 }); }

  logger.info("infrastructure.secret_vault.connected", {
    source: "infrastructure/secret-vaults",
    userId,
    vaultId: data.id,
  });
  return NextResponse.json({ vault: data }, { status: 201 });
}

export async function DELETE(request: NextRequest) {
  if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Same-origin request required." }, { status: 403, headers: { "Cache-Control": "no-store" } });
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

  const id = request.nextUrl.searchParams.get("id")?.trim() || "";
  if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Valid id UUID query parameter is required." }, { status: 400 });

  const { data, error } = await supabaseAdmin
    .from("external_secret_vaults")
    .delete()
    .eq("id", id)
    .eq("user_id", userId)
    .select("id")
    .maybeSingle();
  if (error) { logger.warn("infrastructure.secret_vault.delete_failed", { source: "infrastructure/secret-vaults", userId, code: error.code }); return NextResponse.json({ error: "Failed to delete secret vault." }, { status: 500 }); }
  if (!data) return NextResponse.json({ error: "External secret vault not found." }, { status: 404 });

  logger.info("infrastructure.secret_vault.deleted", { source: "infrastructure/secret-vaults", userId, vaultId: id });
  return NextResponse.json({ ok: true }, { status: 200 });
}
