import { NextResponse, type NextRequest } from "next/server";
import { resolvePublicHubOrigin } from "@/lib/infrastructure/cli-auth";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { reserveFailureBudget, resetFailureBudget } from "@/lib/rate-limit";
import {
  CONSOLE_LOCK_COOKIE,
  CONSOLE_LOCK_TTL_SECONDS,
  createConsoleUnlockToken,
  verifyConsoleUnlockToken,
} from "@/lib/security/console-lock";
import {
  isLocalAuthMode,
  requireLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
  SELF_HOST_USER_ID,
} from "@/lib/self-host/config";
import {
  consumePasskeyChallenge,
  createPasskeyChallenge,
  validateSpkiPublicKey,
  verifyPasskeyAssertion,
} from "@/lib/self-host/passkeys";
import { isSameOriginRequest, isSecureCookieRequest } from "@/lib/self-host/request-origin";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";
import { supabaseAdmin } from "@/lib/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=self_host.passkey */

const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9_-]{16,1024}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function requireOperator(request: NextRequest) {
  requireLocalAuthMode();
  const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
  return verifyLocalSessionToken({
    token: cookieToken,
    secret: requireLocalJwtSecret(),
  });
}

export async function GET(request: NextRequest) {
  if (!isLocalAuthMode()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  try {
    const claims = await requireOperator(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const origin = resolvePublicHubOrigin(request);
    const rpId = new URL(origin).hostname;
    const challenge = createPasskeyChallenge({
      key: `passkey:${claims.sub}`,
      rpId,
      origin,
    });

    let passkeys: Array<{ id: string; credential_id: string; label: string; created_at: string; last_used_at: string | null }> = [];
    if (supabaseAdmin) {
      const { data, error: listError } = await supabaseAdmin
        .from("self_host_passkeys")
        .select("id, credential_id, label, created_at, last_used_at")
        .eq("operator_id", SELF_HOST_USER_ID)
        .order("created_at", { ascending: false });
      if (listError) {
        return NextResponse.json({ error: "Passkeys unavailable." }, { status: 503, headers: { "Cache-Control": "no-store" } });
      }
      passkeys = data ?? [];
    }

    return NextResponse.json(
      { rpId, origin, challenge: challenge.challenge, expiresAt: challenge.expiresAt, passkeys },
      { status: 200, headers: { "Cache-Control": "no-store" } },
    );
  } catch {
    return NextResponse.json(
      { error: "Passkeys unavailable." },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export async function POST(request: NextRequest) {
  if (!isLocalAuthMode()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  try {
    const claims = await requireOperator(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin passkey requests are not allowed." }, { status: 403 });
    }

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

    const action = typeof body.action === "string" ? body.action.trim() : "register";

    if (action === "verify") {
      const verifyBudgetKey = `passkey-verify:${claims.sub}`;
      const budget = reserveFailureBudget(verifyBudgetKey, { maxAttempts: 10, windowMs: 10 * 60 * 1000, maxLockoutMs: 60 * 60 * 1000 });
      if (!budget.success) {
        return NextResponse.json({ error: "Too many passkey verification attempts. Wait before retrying." }, { status: 429 });
      }
      if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });
      const credentialId = typeof body.credentialId === "string" ? body.credentialId.trim() : "";
      const clientDataJsonB64Url = typeof body.clientDataJsonB64Url === "string" ? body.clientDataJsonB64Url.trim() : "";
      const authenticatorDataB64Url = typeof body.authenticatorDataB64Url === "string" ? body.authenticatorDataB64Url.trim() : "";
      const signatureB64Url = typeof body.signatureB64Url === "string" ? body.signatureB64Url.trim() : "";
      if (!CREDENTIAL_ID_PATTERN.test(credentialId) || !clientDataJsonB64Url || !authenticatorDataB64Url || !signatureB64Url) {
        return NextResponse.json({ error: "Missing WebAuthn assertion fields." }, { status: 400 });
      }
      const pending = consumePasskeyChallenge(`passkey:${claims.sub}`);
      if (!pending) {
        return NextResponse.json({ error: "No active passkey challenge. Request a new challenge first." }, { status: 400 });
      }
      const { data: row, error: rowErr } = await supabaseAdmin
        .from("self_host_passkeys")
        .select("id, public_key_spki_b64, algorithm, sign_count")
        .eq("operator_id", SELF_HOST_USER_ID)
        .eq("credential_id", credentialId)
        .maybeSingle();
      if (rowErr) { logger.warn("self_host.passkey.lookup_failed", { source: "self-host/passkeys", userId: claims.sub, code: rowErr.code }); return NextResponse.json({ error: "Failed to look up passkey." }, { status: 500 }); }
      if (!row) return NextResponse.json({ error: "Passkey not found." }, { status: 404 });

      const check = verifyPasskeyAssertion({
        credential: {
          publicKeySpkiB64: String(row.public_key_spki_b64),
          algorithm: Number(row.algorithm),
          signCount: Number(row.sign_count),
        },
        expectedChallenge: pending.challenge,
        expectedOrigin: pending.origin,
        expectedRpId: pending.rpId,
        clientDataJsonB64Url,
        authenticatorDataB64Url,
        signatureB64Url,
      });
      if (!check.ok) {
        return NextResponse.json({ error: check.error }, { status: 401 });
      }
      await supabaseAdmin
        .from("self_host_passkeys")
        .update({ sign_count: check.nextSignCount, last_used_at: new Date().toISOString() })
        .eq("id", row.id);

      resetFailureBudget(verifyBudgetKey);
      const unlockToken = createConsoleUnlockToken({ userId: claims.sub });
      const res = NextResponse.json({ ok: true, unlocked: true }, { status: 200 });
      const isHttps = isSecureCookieRequest(request);
      res.cookies.set(CONSOLE_LOCK_COOKIE, unlockToken, {
        httpOnly: true,
        sameSite: "strict",
        secure: isHttps,
        maxAge: CONSOLE_LOCK_TTL_SECONDS,
        path: "/",
      });
      logger.info("self_host.passkey.verify", { source: "self-host/passkeys", userId: claims.sub, passkeyId: row.id });
      return res;
    }

    const unlockCookie = readCookieValue(request.headers.get("cookie"), CONSOLE_LOCK_COOKIE);
    if (!verifyConsoleUnlockToken({ token: unlockCookie, expectedUserId: claims.sub }).unlocked) {
      return NextResponse.json({ error: "Console unlock required before registering a passkey.", code: "console_locked" }, { status: 403 });
    }
    const credentialId = typeof body.credentialId === "string" ? body.credentialId.trim() : "";
    const publicKeySpkiB64 = typeof body.publicKeySpkiB64 === "string" ? body.publicKeySpkiB64.trim() : "";
    const algorithm = typeof body.algorithm === "number" ? body.algorithm : -7;
    const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : "Passkey";

    if (!CREDENTIAL_ID_PATTERN.test(credentialId)) {
      return NextResponse.json({ error: "Invalid credentialId format." }, { status: 400 });
    }
    const keyCheck = validateSpkiPublicKey(publicKeySpkiB64, algorithm);
    if (!keyCheck.ok) {
      return NextResponse.json({ error: keyCheck.error }, { status: 400 });
    }

    if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

    const { data, error } = await supabaseAdmin
      .from("self_host_passkeys")
      .insert({
        operator_id: SELF_HOST_USER_ID,
        credential_id: credentialId,
        public_key_spki_b64: publicKeySpkiB64,
        algorithm,
        label,
      })
      .select("id, credential_id, label, created_at")
      .single();

    if (error) { logger.warn("self_host.passkey.register_failed", { source: "self-host/passkeys", userId: claims.sub, code: error.code }); return NextResponse.json({ error: "Failed to register passkey." }, { status: 400 }); }
    logger.info("self_host.passkey.register", { source: "self-host/passkeys", userId: claims.sub, passkeyId: data.id });
    return NextResponse.json({ passkey: data }, { status: 201 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to process passkey request." },
      { status: 503 },
    );
  }
}

export async function DELETE(request: NextRequest) {
  if (!isLocalAuthMode()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  try {
    const claims = await requireOperator(request);
    if (!claims) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    if (!isSameOriginRequest(request)) {
      return NextResponse.json({ error: "Cross-origin passkey deletion is not allowed." }, { status: 403 });
    }
    const unlockCookie = readCookieValue(request.headers.get("cookie"), CONSOLE_LOCK_COOKIE);
    if (!verifyConsoleUnlockToken({ token: unlockCookie, expectedUserId: claims.sub }).unlocked) {
      return NextResponse.json({ error: "Console unlock required before deleting a passkey.", code: "console_locked" }, { status: 403 });
    }
    if (!supabaseAdmin) return NextResponse.json({ error: "Database unavailable." }, { status: 503 });

    const id = request.nextUrl.searchParams.get("id")?.trim() || "";
    if (!UUID_PATTERN.test(id)) return NextResponse.json({ error: "Valid id UUID query parameter is required." }, { status: 400 });

    const { data, error } = await supabaseAdmin
      .from("self_host_passkeys")
      .delete()
      .eq("id", id)
      .eq("operator_id", SELF_HOST_USER_ID)
      .select("id")
      .maybeSingle();
    if (error) { logger.warn("self_host.passkey.delete_failed", { source: "self-host/passkeys", userId: claims.sub, code: error.code }); return NextResponse.json({ error: "Failed to delete passkey." }, { status: 400 }); }
    if (!data) return NextResponse.json({ error: "Passkey not found." }, { status: 404 });
    logger.info("self_host.passkey.delete", { source: "self-host/passkeys", userId: claims.sub, passkeyId: id });
    return NextResponse.json({ ok: true }, { status: 200 });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Failed to delete passkey." },
      { status: 503 },
    );
  }
}
