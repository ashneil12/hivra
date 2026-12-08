import crypto from "node:crypto";
import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";
import { supabaseAdmin } from "@/lib/supabase";
import { readBearerToken } from "@/lib/self-host/session-token";

export const CLI_HUB_TOKEN_PREFIX = "hvu_";
export const CLI_DEVICE_CODE_PREFIX = "hvd_";
export const CLI_EXCHANGE_CODE_PREFIX = "hvx_";
export const CLI_DEVICE_SESSION_TTL_SECONDS = 600;
export const CLI_EXCHANGE_CODE_TTL_SECONDS = 300;
export const CLI_DEVICE_POLL_INTERVAL_SECONDS = 2;

export const DEFAULT_CLI_SCOPES = [
  "hosts:read",
  "hosts:write",
  "hosts:files",
  "hosts:jobs",
  "computers:read",
  "computers:exec",
  "computers:launch",
  "computers:manage",
  "fleet:read",
  "fleet:write",
  "secrets:write",
  "models:use",
] as const;

export type CliHubScope = (typeof DEFAULT_CLI_SCOPES)[number];

export function hasCliScope(resolved: ResolvedHubUser | null, requiredScope: CliHubScope): boolean {
  if (!resolved) return false;
  if (resolved.authMethod === "session") return true;
  const scopes = resolved.scopes ?? [];
  if (scopes.includes("*") || scopes.includes(requiredScope)) return true;
  // Backward compatibility for tokens minted before granular sub-scopes existed.
  if ((requiredScope === "hosts:files" || requiredScope === "hosts:jobs" || requiredScope === "fleet:write") && scopes.includes("hosts:write")) {
    return true;
  }
  if (requiredScope === "fleet:read" && (scopes.includes("hosts:read") || scopes.includes("computers:read"))) {
    return true;
  }
  if (requiredScope === "models:use" && scopes.includes("computers:exec")) {
    return true;
  }
  return false;
}

export function isDirectCliTokenRequest(request: NextRequest, resolved: ResolvedHubUser | null): boolean {
  return (
    resolved?.authMethod === "cli_token" &&
    !request.headers.get("cookie") &&
    !request.headers.get("origin") &&
    !request.headers.get("sec-fetch-site")
  );
}

const USER_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export const CliAuthStartSchema = z.object({
  codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/, "Invalid PKCE codeChallenge."),
  label: z.string().trim().min(1).max(80).optional(),
}).strict();

export const CliAuthApproveSchema = z.object({
  userCode: z.string().trim().min(4).max(32),
}).strict();

export const CliAuthPollSchema = z.object({
  deviceCode: z.string().trim().min(20).max(160),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/, "Invalid PKCE codeVerifier."),
}).strict();

export const CliExchangeCodeCreateSchema = z.object({
  label: z.string().trim().min(1).max(80).optional(),
}).strict();

export const CliExchangeRedeemSchema = z.object({
  code: z.string().trim().min(20).max(160),
  label: z.string().trim().min(1).max(80).optional(),
}).strict();

export interface CliHubTokenSummary {
  id: string;
  label: string;
  scopes: string[];
  lastUsedAt: string | null;
  createdAt: string;
}

export interface IssuedCliHubToken {
  id: string;
  label: string;
  token: string;
  scopes: string[];
  createdAt: string;
}

export interface ResolvedHubUser {
  userId: string;
  authMethod: "session" | "cli_token";
  scopes?: string[];
  tokenId?: string;
}

export function hashCliSecret(raw: string): string {
  return crypto.createHash("sha256").update(raw, "utf8").digest("hex");
}

export function generateUserCode(): string {
  let chars = "";
  for (let i = 0; i < 8; i += 1) {
    chars += USER_CODE_ALPHABET[crypto.randomInt(0, USER_CODE_ALPHABET.length)];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normalizeUserCode(raw: string): string | null {
  const cleaned = raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== 8) return null;
  for (let i = 0; i < cleaned.length; i += 1) {
    if (!USER_CODE_ALPHABET.includes(cleaned[i])) return null;
  }
  return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
}

export function computePkceS256(codeVerifier: string): string {
  return crypto
    .createHash("sha256")
    .update(codeVerifier, "utf8")
    .digest("base64url");
}

export function verifyPkceS256(codeVerifier: string, expectedChallenge: string): boolean {
  const actual = Buffer.from(computePkceS256(codeVerifier), "utf8");
  const expected = Buffer.from(expectedChallenge, "utf8");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

function stripTrailingSlashes(raw: string): string {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return raw.slice(0, end);
}

export function resolvePublicHubOrigin(request: NextRequest): string {
  const configured = process.env.NEXT_PUBLIC_APP_URL?.trim();
  if (configured) {
    try {
      return stripTrailingSlashes(new URL(configured).origin);
    } catch {
      // Ignore malformed env value and fall back to request headers.
    }
  }
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const hostHeader = request.headers.get("host")?.trim();
  const trustForwarded =
    process.env.HIVRA_TRUST_FORWARDED_HEADERS === "true" || process.env.VERCEL === "1";
  const host =
    forwardedHost &&
    hostHeader &&
    hostHeader.toLowerCase() !== forwardedHost.toLowerCase() &&
    !trustForwarded
      ? hostHeader
      : forwardedHost || hostHeader;
  const forwardedProto = trustForwarded
    ? request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim()
    : undefined;
  const proto = forwardedProto || request.nextUrl.protocol.replace(/:$/, "");
  if (host && /^[A-Za-z0-9.:[\]-]+$/.test(host) && (proto === "http" || proto === "https")) {
    try {
      return stripTrailingSlashes(new URL(`${proto}://${host}`).origin);
    } catch {
      // Fall through to request.nextUrl.origin.
    }
  }
  return stripTrailingSlashes(request.nextUrl.origin);
}

export function extractCliHubToken(request?: NextRequest | Request | null): string | null {
  if (!request?.headers) return null;
  const explicitHeader = request.headers.get("x-hivra-token")?.trim();
  if (explicitHeader && explicitHeader.startsWith(CLI_HUB_TOKEN_PREFIX)) {
    return explicitHeader;
  }
  const bearer = readBearerToken(request.headers.get("authorization"));
  if (bearer && bearer.startsWith(CLI_HUB_TOKEN_PREFIX)) {
    return bearer;
  }
  return null;
}

function sanitizeLabel(label?: string | null): string {
  const trimmed = (label ?? "").trim();
  if (!trimmed) return "Coding Agent";
  return trimmed.slice(0, 80);
}

export async function issueCliHubToken(
  userId: string,
  label?: string,
  scopes: readonly string[] = DEFAULT_CLI_SCOPES,
): Promise<IssuedCliHubToken> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const rawToken = `${CLI_HUB_TOKEN_PREFIX}${crypto.randomBytes(32).toString("hex")}`;
  const tokenHash = hashCliSecret(rawToken);
  const safeLabel = sanitizeLabel(label);
  const scopeList = [...scopes];

  const { data, error } = await supabaseAdmin
    .from("hivra_cli_tokens")
    .insert({
      user_id: userId,
      label: safeLabel,
      token_hash: tokenHash,
      scopes: scopeList,
    })
    .select("id, label, scopes, created_at")
    .single();

  if (error || !data) {
    throw new Error(error?.message || "Failed to issue CLI hub token.");
  }

  return {
    id: String(data.id),
    label: String(data.label),
    token: rawToken,
    scopes: Array.isArray(data.scopes) ? data.scopes.map(String) : scopeList,
    createdAt: String(data.created_at),
  };
}

export async function authenticateCliHubToken(
  rawToken: string,
): Promise<{ userId: string; tokenId: string; scopes: string[] } | null> {
  if (!rawToken || !rawToken.startsWith(CLI_HUB_TOKEN_PREFIX)) return null;
  if (!supabaseAdmin) return null;

  const tokenHash = hashCliSecret(rawToken);
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_tokens")
    .select("id, user_id, scopes, revoked_at")
    .eq("token_hash", tokenHash)
    .is("revoked_at", null)
    .maybeSingle();

  if (error || !data || !data.user_id) return null;

  // Best-effort last_used_at update; never fail auth on telemetry write.
  void supabaseAdmin
    .from("hivra_cli_tokens")
    .update({ last_used_at: new Date().toISOString() })
    .eq("id", data.id)
    .then(() => undefined, () => undefined);

  return {
    userId: String(data.user_id),
    tokenId: String(data.id),
    scopes: Array.isArray(data.scopes) ? data.scopes.map(String) : [...DEFAULT_CLI_SCOPES],
  };
}

export async function resolveHubUserId(
  request?: NextRequest | Request | null,
): Promise<ResolvedHubUser | null> {
  const cliToken = extractCliHubToken(request);
  if (cliToken !== null) {
    const authed = await authenticateCliHubToken(cliToken);
    if (!authed) return null;
    return {
      userId: authed.userId,
      authMethod: "cli_token",
      scopes: authed.scopes,
      tokenId: authed.tokenId,
    };
  }

  const session = await auth();
  if (!session?.userId) return null;
  return {
    userId: session.userId,
    authMethod: "session",
  };
}

export async function listCliHubTokens(userId: string): Promise<CliHubTokenSummary[]> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_tokens")
    .select("id, label, scopes, last_used_at, created_at")
    .eq("user_id", userId)
    .is("revoked_at", null)
    .order("created_at", { ascending: false })
    .limit(50);

  if (error) throw new Error(error.message || "Failed to list CLI hub tokens.");
  return (Array.isArray(data) ? data : []).map((row) => ({
    id: String(row.id),
    label: String(row.label),
    scopes: Array.isArray(row.scopes) ? row.scopes.map(String) : [...DEFAULT_CLI_SCOPES],
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdAt: String(row.created_at),
  }));
}

export async function revokeCliHubToken(userId: string, tokenId: string): Promise<boolean> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", tokenId)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .select("id")
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to revoke CLI hub token.");
  return Boolean(data?.id);
}

export async function createCliDeviceSession(input: {
  codeChallenge: string;
  label?: string;
}): Promise<{
  deviceCode: string;
  userCode: string;
  expiresAt: string;
  intervalSeconds: number;
  label: string;
}> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const deviceCode = `${CLI_DEVICE_CODE_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
  const userCode = generateUserCode();
  const expiresAt = new Date(Date.now() + CLI_DEVICE_SESSION_TTL_SECONDS * 1000).toISOString();
  const label = sanitizeLabel(input.label);

  const { error } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .insert({
      kind: "device",
      user_code: userCode,
      code_hash: hashCliSecret(deviceCode),
      code_challenge: input.codeChallenge,
      label,
      expires_at: expiresAt,
    });

  if (error) throw new Error(error.message || "Failed to start CLI login session.");
  return {
    deviceCode,
    userCode,
    expiresAt,
    intervalSeconds: CLI_DEVICE_POLL_INTERVAL_SECONDS,
    label,
  };
}

export async function approveCliDeviceSession(
  userId: string,
  rawUserCode: string,
): Promise<{ ok: true; label: string; userCode: string } | { ok: false; status: number; error: string }> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const userCode = normalizeUserCode(rawUserCode);
  if (!userCode) {
    return { ok: false, status: 400, error: "Enter the 8-character code shown in your terminal." };
  }

  const nowIso = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .update({
      user_id: userId,
      approved_at: nowIso,
    })
    .eq("kind", "device")
    .eq("user_code", userCode)
    .is("approved_at", null)
    .is("claimed_at", null)
    .gt("expires_at", nowIso)
    .select("id, label")
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to approve CLI login.");
  if (!data?.id) {
    return { ok: false, status: 404, error: "That sign-in code is invalid, already used, or expired." };
  }

  return { ok: true, label: String(data.label), userCode };
}

export type CliDevicePollResult =
  | { status: "pending" }
  | { status: "approved"; token: string; label: string; scopes: string[] }
  | { status: "error"; statusCode: number; error: string };

export async function pollCliDeviceSession(input: {
  deviceCode: string;
  codeVerifier: string;
}): Promise<CliDevicePollResult> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (!input.deviceCode.startsWith(CLI_DEVICE_CODE_PREFIX)) {
    return { status: "error", statusCode: 400, error: "Invalid device login code." };
  }

  const codeHash = hashCliSecret(input.deviceCode);
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .select("id, kind, code_challenge, label, user_id, approved_at, claimed_at, expires_at")
    .eq("code_hash", codeHash)
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to check CLI login session.");
  if (!data || data.kind !== "device") {
    return { status: "error", statusCode: 404, error: "Login session not found." };
  }

  if (data.claimed_at) {
    return { status: "error", statusCode: 410, error: "Login session already completed." };
  }

  const expiresMs = Date.parse(String(data.expires_at));
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return { status: "error", statusCode: 410, error: "Login session expired. Start login again." };
  }

  if (!data.code_challenge || !verifyPkceS256(input.codeVerifier, String(data.code_challenge))) {
    return { status: "error", statusCode: 401, error: "PKCE verification failed." };
  }

  if (!data.approved_at || !data.user_id) {
    return { status: "pending" };
  }

  const nowIso = new Date().toISOString();
  const { data: claimed, error: claimErr } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .update({ claimed_at: nowIso })
    .eq("id", data.id)
    .is("claimed_at", null)
    .select("id")
    .maybeSingle();

  if (claimErr) throw new Error(claimErr.message || "Failed to finalize CLI login.");
  if (!claimed?.id) {
    return { status: "error", statusCode: 410, error: "Login session already claimed." };
  }

  const issued = await issueCliHubToken(String(data.user_id), String(data.label));
  return {
    status: "approved",
    token: issued.token,
    label: issued.label,
    scopes: issued.scopes,
  };
}

export async function createCliExchangeCode(
  userId: string,
  label?: string,
): Promise<{ code: string; expiresAt: string; label: string }> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const rawCode = `${CLI_EXCHANGE_CODE_PREFIX}${crypto.randomBytes(24).toString("hex")}`;
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + CLI_EXCHANGE_CODE_TTL_SECONDS * 1000).toISOString();
  const safeLabel = sanitizeLabel(label || "Coding Agents");

  const { error } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .insert({
      kind: "exchange",
      code_hash: hashCliSecret(rawCode),
      label: safeLabel,
      user_id: userId,
      approved_at: nowIso,
      expires_at: expiresAt,
    });

  if (error) throw new Error(error.message || "Failed to create coding-agent connect code.");
  return { code: rawCode, expiresAt, label: safeLabel };
}

export async function redeemCliExchangeCode(
  rawCode: string,
  labelOverride?: string,
): Promise<{ ok: true; token: string; label: string; scopes: string[] } | { ok: false; status: number; error: string }> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (!rawCode.startsWith(CLI_EXCHANGE_CODE_PREFIX)) {
    return { ok: false, status: 400, error: "Invalid coding-agent connect code." };
  }

  const nowIso = new Date().toISOString();
  const codeHash = hashCliSecret(rawCode);
  const { data, error } = await supabaseAdmin
    .from("hivra_cli_auth_sessions")
    .update({ claimed_at: nowIso })
    .eq("kind", "exchange")
    .eq("code_hash", codeHash)
    .is("claimed_at", null)
    .gt("expires_at", nowIso)
    .select("id, user_id, label")
    .maybeSingle();

  if (error) throw new Error(error.message || "Failed to redeem connect code.");
  if (!data?.id || !data.user_id) {
    return { ok: false, status: 401, error: "Connect code is invalid, expired, or already used." };
  }

  const issued = await issueCliHubToken(
    String(data.user_id),
    labelOverride ? sanitizeLabel(labelOverride) : String(data.label),
  );
  return {
    ok: true,
    token: issued.token,
    label: issued.label,
    scopes: issued.scopes,
  };
}
