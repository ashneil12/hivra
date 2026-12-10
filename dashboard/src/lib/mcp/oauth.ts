import "server-only";

import crypto from "node:crypto";
import {
  hashCliSecret,
  issueCliHubToken,
  verifyPkceS256,
  type CliHubScope,
} from "@/lib/infrastructure/cli-auth";
import { supabaseAdmin } from "@/lib/supabase";

export const OAUTH_SCOPES = ["hub:read", "hub:write", "hub:exec"] as const;
export type OAuthScope = (typeof OAUTH_SCOPES)[number];

const GRANT_CODE_TAG = "hvo_";
export const OAUTH_CODE_PREFIX = GRANT_CODE_TAG;
export const OAUTH_CLIENT_PREFIX = "hvc_";
export const OAUTH_CODE_TTL_SECONDS = 5 * 60;

export const OAUTH_SCOPE_DESCRIPTIONS: Record<OAuthScope, { label: string; description: string }> = {
  "hub:read": {
    label: "Inspect hosts & computers",
    description: "List paired hosts, cloud computers, targets, services, jobs, and security posture.",
  },
  "hub:write": {
    label: "Launch & manage computers",
    description: "Launch, start, stop, resize computers, manage jobs/files, and use fleet models.",
  },
  "hub:exec": {
    label: "Run commands & manage secrets",
    description: "Execute shell commands on hosts/computers and manage encrypted Fleet Secrets.",
  },
};

export function normalizeOAuthScopes(requested: string | readonly string[] | null | undefined): OAuthScope[] {
  const rawList = Array.isArray(requested)
    ? requested
    : String(requested || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
  const selected = new Set<OAuthScope>(["hub:read"]);
  for (const item of rawList) {
    if ((OAUTH_SCOPES as readonly string[]).includes(item)) {
      selected.add(item as OAuthScope);
    }
  }
  if (selected.has("hub:exec")) {
    selected.add("hub:write");
  }
  return OAUTH_SCOPES.filter((s) => selected.has(s));
}

export function expandOAuthScopesToCliScopes(oauthScopes: readonly OAuthScope[]): CliHubScope[] {
  const out = new Set<CliHubScope>(["hosts:read", "computers:read", "fleet:read"]);
  if (oauthScopes.includes("hub:write") || oauthScopes.includes("hub:exec")) {
    for (const s of [
      "hosts:write",
      "hosts:files",
      "hosts:jobs",
      "computers:launch",
      "computers:manage",
      "fleet:write",
      "models:use",
    ] as const) {
      out.add(s);
    }
  }
  if (oauthScopes.includes("hub:exec")) {
    out.add("computers:exec");
    out.add("secrets:write");
  }
  return [...out];
}

export function isValidOAuthRedirectUri(rawUri: string): boolean {
  try {
    const parsed = new URL(rawUri);
    if (parsed.hash || parsed.username || parsed.password) return false;
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") {
      const h = parsed.hostname.toLowerCase();
      return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

export interface RegisteredOAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAt: string;
}

export async function registerOAuthClient(input: {
  clientName: string;
  redirectUris: string[];
  ipHash?: string;
}): Promise<RegisteredOAuthClient> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  const clientName = input.clientName.trim().slice(0, 80) || "MCP Client";
  const redirectUris = [...new Set(input.redirectUris.map((u) => u.trim()))].filter(isValidOAuthRedirectUri);
  if (redirectUris.length === 0 || redirectUris.length > 10) {
    throw new Error("At least one valid https:// or loopback redirect_uri is required.");
  }

  const clientId = `${OAUTH_CLIENT_PREFIX}${crypto.randomBytes(16).toString("hex")}`;
  const { data, error } = await supabaseAdmin
    .from("mcp_oauth_clients")
    .insert({
      client_id: clientId,
      client_name: clientName,
      redirect_uris: redirectUris,
      created_ip_hash: input.ipHash || null,
    })
    .select("client_id, client_name, redirect_uris, created_at")
    .single();

  if (error || !data) {
    throw new Error(error?.message || "Failed to register OAuth client.");
  }
  return {
    clientId: String(data.client_id),
    clientName: String(data.client_name),
    redirectUris: Array.isArray(data.redirect_uris) ? data.redirect_uris.map(String) : redirectUris,
    createdAt: String(data.created_at),
  };
}

export async function getOAuthClient(clientId: string): Promise<RegisteredOAuthClient | null> {
  if (!supabaseAdmin || !clientId.startsWith(OAUTH_CLIENT_PREFIX)) return null;
  const { data, error } = await supabaseAdmin
    .from("mcp_oauth_clients")
    .select("client_id, client_name, redirect_uris, created_at")
    .eq("client_id", clientId)
    .maybeSingle();
  if (error || !data) return null;
  return {
    clientId: String(data.client_id),
    clientName: String(data.client_name),
    redirectUris: Array.isArray(data.redirect_uris) ? data.redirect_uris.map(String) : [],
    createdAt: String(data.created_at),
  };
}

export async function createOAuthAuthorizationCode(input: {
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: readonly OAuthScope[];
}): Promise<{ code: string; expiresAt: string }> {
  if (!supabaseAdmin) throw new Error("Database unavailable.");
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(input.codeChallenge)) {
    throw new Error("Invalid PKCE S256 code_challenge.");
  }
  const rawCode = `${GRANT_CODE_TAG}${crypto.randomBytes(24).toString("base64url")}`;
  const codeHash = hashCliSecret(rawCode);
  const expiresAt = new Date(Date.now() + OAUTH_CODE_TTL_SECONDS * 1000).toISOString();

  const { error } = await supabaseAdmin.from("mcp_oauth_codes").insert({
    code_hash: codeHash,
    client_id: input.clientId,
    user_id: input.userId,
    redirect_uri: input.redirectUri,
    code_challenge: input.codeChallenge,
    scopes: [...input.scopes],
    expires_at: expiresAt,
  });
  if (error) throw new Error(`Failed to create authorization code: ${error.message}`);
  return { code: rawCode, expiresAt };
}

export async function exchangeOAuthAuthorizationCode(input: {
  code: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
}): Promise<{ accessToken: string; tokenType: "Bearer"; scope: string; tokenId: string } | null> {
  const db = supabaseAdmin;
  if (!db) return null;
  if (!input.code.startsWith(GRANT_CODE_TAG)) return null;
  const codeHash = hashCliSecret(input.code);

  const { data: row, error } = await db
    .from("mcp_oauth_codes")
    .select("code_hash, client_id, user_id, redirect_uri, code_challenge, scopes, expires_at, consumed_at, issued_token_id")
    .eq("code_hash", codeHash)
    .maybeSingle();

  const revokeIssuedToken = async (tokenId: unknown) => {
    if (typeof tokenId !== "string" || !tokenId) return;
    await db
      .from("hivra_cli_tokens")
      .update({ revoked_at: new Date().toISOString() })
      .eq("id", tokenId)
      .is("revoked_at", null);
  };

  if (error || !row) return null;
  if (row.consumed_at) {
    // RFC 6749 §4.1.2: authorization code replay must revoke any previously issued token.
    await revokeIssuedToken(row.issued_token_id);
    return null;
  }
  if (String(row.client_id) !== input.clientId || String(row.redirect_uri) !== input.redirectUri) {
    return null;
  }
  const expiresMs = Date.parse(String(row.expires_at));
  if (!Number.isFinite(expiresMs) || expiresMs <= Date.now()) {
    return null;
  }
  if (!verifyPkceS256(input.codeVerifier, String(row.code_challenge))) {
    return null;
  }

  const { data: claimed, error: claimError } = await db
    .from("mcp_oauth_codes")
    .update({ consumed_at: new Date().toISOString() })
    .eq("code_hash", codeHash)
    .is("consumed_at", null)
    .select("code_hash")
    .maybeSingle();
  if (claimError) {
    return null;
  }
  if (!claimed) {
    const { data: replayed, error: replayError } = await db
      .from("mcp_oauth_codes")
      .select("issued_token_id")
      .eq("code_hash", codeHash)
      .maybeSingle();
    if (!replayError) {
      await revokeIssuedToken(replayed?.issued_token_id);
    }
    return null;
  }

  const client = await getOAuthClient(input.clientId);
  const oauthScopes = normalizeOAuthScopes(Array.isArray(row.scopes) ? row.scopes.map(String) : []);
  const cliScopes = expandOAuthScopesToCliScopes(oauthScopes);
  const issued = await issueCliHubToken(
    String(row.user_id),
    `MCP: ${client?.clientName || "OAuth Client"}`,
    cliScopes,
  );

  await db
    .from("mcp_oauth_codes")
    .update({ issued_token_id: issued.id })
    .eq("code_hash", codeHash);

  return {
    accessToken: issued.token,
    tokenType: "Bearer",
    scope: oauthScopes.join(" "),
    tokenId: issued.id,
  };
}

export async function revokeOAuthToken(rawToken: string): Promise<boolean> {
  if (!supabaseAdmin || !rawToken) return false;
  const tokenHash = hashCliSecret(rawToken.trim());
  const { error } = await supabaseAdmin
    .from("hivra_cli_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("token_hash", tokenHash)
    .is("revoked_at", null);
  return !error;
}
