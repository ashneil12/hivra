import { decryptSecret, encryptSecret } from "@/lib/crypto";
import type { OrgBrainConfig } from "./brain-types";
import { AgentNetworkError } from "./store";

export function hasStoredGbrainBearerToken(
  profile: Record<string, unknown> | null | undefined,
): boolean {
  if (!profile || typeof profile !== "object") return false;
  if (typeof profile.bearerTokenEncrypted === "string" && profile.bearerTokenEncrypted.trim().length > 0) {
    return true;
  }
  return typeof profile.bearerToken === "string" && profile.bearerToken.trim().length > 0;
}

export function encryptGbrainBearerToken(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (!trimmed) {
    throw new AgentNetworkError("gbrain bearer token must not be empty", 400);
  }
  try {
    return encryptSecret(trimmed);
  } catch {
    throw new AgentNetworkError(
      "Server ENCRYPTION_KEY is required to store gbrain credentials securely",
      503,
    );
  }
}

export function resolveStoredGbrainBearerToken(
  profile: Record<string, unknown> | null | undefined,
): string {
  if (!profile || typeof profile !== "object") return "";
  if (typeof profile.bearerTokenEncrypted === "string" && profile.bearerTokenEncrypted.trim().length > 0) {
    try {
      return decryptSecret(profile.bearerTokenEncrypted.trim()).trim();
    } catch {
      throw new AgentNetworkError(
        "Stored gbrain credentials could not be decrypted; re-enter your bearer token",
        503,
      );
    }
  }
  if (typeof profile.bearerToken === "string") {
    return profile.bearerToken.trim();
  }
  return "";
}

export function sanitizeGbrainPoolProfile(
  profile: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!profile || typeof profile !== "object") return null;
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(profile)) {
    if (key === "bearerToken" || key === "bearerTokenEncrypted") continue;
    sanitized[key] = value;
  }
  sanitized.hasBearerToken = hasStoredGbrainBearerToken(profile);
  return sanitized;
}

export function sanitizeOrgBrainConfigForClient(
  config: OrgBrainConfig | null,
): OrgBrainConfig | null {
  if (!config) return null;
  const sanitizedProfile = sanitizeGbrainPoolProfile(config.gbrainPoolProfile);
  return {
    ...config,
    gbrainPoolProfile: sanitizedProfile ?? {},
  };
}

export function isManagedGbrainPoolConfigured(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const rawEndpoint = env.HIVRA_GBRAIN_MANAGED_ENDPOINT?.trim() ?? "";
  const rawToken = env.HIVRA_GBRAIN_BEARER_TOKEN?.trim() ?? "";
  if (!rawEndpoint || !rawToken) return false;
  try {
    const parsed = new URL(rawEndpoint);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveManagedGbrainEndpointsForOrg(
  orgId: string,
  env: Record<string, string | undefined> = process.env,
): { baseOrigin: string; mcpEndpoint: string; wakeEndpoint: string } | null {
  const rawEndpoint = env.HIVRA_GBRAIN_MANAGED_ENDPOINT?.trim() ?? "";
  if (!rawEndpoint) return null;
  let base = rawEndpoint;
  while (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    return null;
  }
  const encodedOrgId = encodeURIComponent(orgId);
  return {
    baseOrigin: parsed.origin,
    mcpEndpoint: `${base}/orgs/${encodedOrgId}/mcp`,
    wakeEndpoint: `${base}/orgs/${encodedOrgId}/wake`,
  };
}

export function isExactManagedGbrainEndpointForOrg(
  endpoint: string,
  orgId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const managed = resolveManagedGbrainEndpointsForOrg(orgId, env);
  if (!managed) return false;
  try {
    const target = new URL(endpoint.trim());
    const expected = new URL(managed.mcpEndpoint);
    if (target.username || target.password || target.search || target.hash) {
      return false;
    }
    return target.origin === expected.origin && target.pathname === expected.pathname;
  } catch {
    return false;
  }
}
