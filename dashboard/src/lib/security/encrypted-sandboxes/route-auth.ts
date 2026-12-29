import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import {
  authenticateCliHubToken,
  extractCliHubToken,
  hasCliScope,
  type CliHubScope,
} from "@/lib/infrastructure/cli-auth";
import { readBearerToken } from "@/lib/self-host/session-token";
import { EncryptedAccessError } from "./errors";

export interface EncryptedRoutePrincipal {
  readonly userId: string;
  readonly authChannel: "cookie" | "bearer" | "api_key" | "mcp" | "unknown";
  readonly sessionOrigin: "web" | "cli" | "mobile" | "desktop_webview" | "unknown";
  readonly scopes: readonly string[] | null;
  readonly tokenId: string | null;
}

export type CustomEncryptedRouteAuthResolver = (
  request: NextRequest,
) => Promise<EncryptedRoutePrincipal | null>;

let customAuthResolver: CustomEncryptedRouteAuthResolver | null = null;

/**
 * Allows managed deployments (`hivra-cloud`) to register a resolver for
 * `hvk_*` API keys or Better Auth sessions without creating merge conflicts
 * in the open-source core control plane.
 */
export function registerEncryptedRouteAuthResolver(
  resolver: CustomEncryptedRouteAuthResolver | null,
): void {
  customAuthResolver = resolver;
}

export function principalHasScope(
  principal: EncryptedRoutePrincipal,
  requiredScope: CliHubScope,
): boolean {
  if (principal.authChannel === "cookie") return true;
  if (!principal.scopes) return false;
  return hasCliScope(
    {
      userId: principal.userId,
      authMethod: "cli_token",
      scopes: [...principal.scopes],
      tokenId: principal.tokenId ?? undefined,
    },
    requiredScope,
  );
}

export async function resolveEncryptedRoutePrincipal(
  request: NextRequest,
): Promise<EncryptedRoutePrincipal | null> {
  if (customAuthResolver) {
    const custom = await customAuthResolver(request);
    if (custom) return custom;
  }

  const cliToken = extractCliHubToken(request);
  if (cliToken !== null) {
    const authed = await authenticateCliHubToken(cliToken);
    if (!authed) return null;
    return {
      userId: authed.userId,
      authChannel: "bearer",
      sessionOrigin: "cli",
      scopes: authed.scopes,
      tokenId: authed.tokenId,
    };
  }

  // Reject unrecognized Bearer credentials (e.g. hvk_* when no API-key resolver is configured)
  // rather than silently falling back to a browser cookie.
  const rawBearer = readBearerToken(request.headers.get("authorization"));
  if (rawBearer) {
    return null;
  }

  const session = await auth();
  if (!session?.userId) return null;

  const clientHeader = (request.headers.get("x-hivra-client-origin") ?? "").trim().toLowerCase();
  const sessionOrigin =
    clientHeader === "mobile"
      ? "mobile"
      : clientHeader === "desktop_webview"
        ? "desktop_webview"
        : "web";

  return {
    userId: session.userId,
    authChannel: "cookie",
    sessionOrigin,
    scopes: null,
    tokenId: null,
  };
}

export function assertPrincipalHasScope(
  principal: EncryptedRoutePrincipal,
  requiredScope: CliHubScope,
): void {
  if (!principalHasScope(principal, requiredScope)) {
    throw new EncryptedAccessError({
      status: 403,
      code: "insufficient_scope",
      message: `Credential lacks required scope: ${requiredScope}.`,
      details: { requiredScope },
    });
  }
}
