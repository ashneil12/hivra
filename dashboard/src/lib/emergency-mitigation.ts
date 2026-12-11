import { canonicalRequestPath } from "./canonical-request-path";
import { trimTrailingSlashes } from "@/lib/string-utils";

export type EmergencyMitigationResult = {
  status: 403 | 405 | 503;
  code:
    | "blocked_internal_header"
    | "server_actions_disabled"
    | "emergency_path_blocked"
    | "emergency_header_blocked"
    | "emergency_read_only";
  reason: string;
  retryAfter?: string;
};

const BLOCKED_INTERNAL_HEADERS = [
  "x-middleware-subrequest",
  "x-middleware-invoke",
] as const;

export const CLERK_AUTH_SERVER_ACTION_PATHS = [
  "/sign-in",
  "/sign-up",
  "/desktop/sign-in",
  "/sso-callback",
] as const;

export function isClerkAuthServerActionPath(pathname: string): boolean {
  const normalizedPath = normalizePath(pathname);
  return CLERK_AUTH_SERVER_ACTION_PATHS.some((rule) => matchesPathRule(normalizedPath, rule));
}

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function normalizePath(raw: string): string {
  const canonical = canonicalRequestPath(raw) ?? raw;
  const trimmed = canonical.trim();
  if (!trimmed) return "";
  const withLeadingSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const withoutTrailing =
    withLeadingSlash.length > 1 ? trimTrailingSlashes(withLeadingSlash) : withLeadingSlash;
  return withoutTrailing.toLowerCase();
}

function parsePathRules(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((entry) => normalizePath(entry))
    .filter((entry) => entry.length > 1);
}

function matchesPathRule(normalizedPath: string, rule: string): boolean {
  return normalizedPath === rule || normalizedPath.startsWith(`${rule}/`);
}

function parseHeaderRules(raw: string | undefined): Array<{ name: string; substring: string | null }> {
  if (!raw) return [];
  const rules: Array<{ name: string; substring: string | null }> = [];
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) {
      rules.push({ name: trimmed.toLowerCase(), substring: null });
    } else {
      const name = trimmed.slice(0, eqIndex).trim().toLowerCase();
      const substring = trimmed.slice(eqIndex + 1).trim().toLowerCase();
      if (name) {
        rules.push({ name, substring: substring || null });
      }
    }
  }
  return rules;
}

export function evaluateEmergencyMitigation(
  request: Pick<Request, "method" | "headers">,
  pathname: string,
  env: Record<string, string | undefined> = process.env,
): EmergencyMitigationResult | null {
  for (const header of BLOCKED_INTERNAL_HEADERS) {
    if (request.headers.has(header)) {
      return {
        status: 403,
        code: "blocked_internal_header",
        reason: "Refused spoofed internal middleware header.",
      };
    }
  }

  const normalizedPath = normalizePath(pathname);

  const rawAllowServerActions = env.HIVRA_ALLOW_SERVER_ACTIONS?.trim().toLowerCase();
  const allowServerActions = rawAllowServerActions === "true";
  const forceBlockAllServerActions = rawAllowServerActions === "false";
  const allowClerkAuthServerAction =
    !forceBlockAllServerActions && isClerkAuthServerActionPath(normalizedPath);
  if (!allowServerActions && !allowClerkAuthServerAction && request.headers.has("next-action")) {
    return {
      status: 405,
      code: "server_actions_disabled",
      reason: "Server Actions are disabled on this deployment.",
    };
  }

  const blockedPaths = parsePathRules(env.HIVRA_EMERGENCY_BLOCKED_PATHS);
  if (blockedPaths.some((rule) => matchesPathRule(normalizedPath, rule))) {
    return {
      status: 503,
      code: "emergency_path_blocked",
      reason: "Endpoint temporarily unavailable for security mitigation.",
      retryAfter: "300",
    };
  }

  const blockedHeaders = parseHeaderRules(env.HIVRA_EMERGENCY_BLOCKED_HEADERS);
  for (const rule of blockedHeaders) {
    const value = request.headers.get(rule.name);
    if (value === null) continue;
    if (rule.substring === null || value.toLowerCase().includes(rule.substring)) {
      return {
        status: 403,
        code: "emergency_header_blocked",
        reason: "Request refused by emergency security policy.",
      };
    }
  }

  const readOnly = env.HIVRA_EMERGENCY_READ_ONLY?.trim().toLowerCase() === "true";
  if (readOnly && STATE_CHANGING_METHODS.has(request.method.toUpperCase())) {
    const allowlist = ["/api/health", ...parsePathRules(env.HIVRA_EMERGENCY_READ_ONLY_ALLOWLIST)];
    if (!allowlist.some((rule) => matchesPathRule(normalizedPath, rule))) {
      return {
        status: 503,
        code: "emergency_read_only",
        reason: "Mutations are temporarily paused for security mitigation.",
        retryAfter: "300",
      };
    }
  }

  return null;
}
