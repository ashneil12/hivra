import "server-only";

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import {
  enforceAuthenticatedRouteRateLimit,
  RATE_LIMIT_PRESETS,
} from "@/lib/authenticated-rate-limit";
import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import { readCanaryLiteQaConfig } from "@/lib/lite-agents/canary-qa";
import { liteWorkerConfig } from "@/lib/lite-agents/client";
import {
  resolveLiteAgentEntitlement,
  type LiteAgentEntitlement,
} from "@/lib/lite-agents/entitlement";
import { isFreeCloudAgentEnabled } from "@/lib/lite-agents/flag";

export type LiteBrowserAccessResult =
  | {
      ok: true;
      userId: string;
      qaMode: boolean;
      entitlement: LiteAgentEntitlement | null;
    }
  | {
      ok: false;
      response: Response;
    };

export function liteNoStoreJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

export async function requireLiteAgentBrowserAccess(
  request: Request,
  options: {
    routeKey: string;
    rateLimit?: { limit: number; windowMs: number };
    kind?: "read" | "write";
  },
): Promise<LiteBrowserAccessResult> {
  const canary = isCanonicalGitCanaryDeployment();
  const workerEnvConfig = liteWorkerConfig();
  const holderOpenOnCanary =
    canary &&
    isFreeCloudAgentEnabled() &&
    process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT === "1" &&
    workerEnvConfig !== null;
  const qaMode = canary && !holderOpenOnCanary;
  const enabled = !qaMode && isFreeCloudAgentEnabled();
  const hidden = () => liteNoStoreJson({ error: "not_found" }, 404);
  if (!enabled && !qaMode) return { ok: false, response: hidden() };

  const { userId } = await auth();
  if (!userId) {
    return {
      ok: false,
      response: enabled ? liteNoStoreJson({ error: "unauthorized" }, 401) : hidden(),
    };
  }

  const config = qaMode ? await readCanaryLiteQaConfig(userId) : workerEnvConfig;
  if (!config) {
    return {
      ok: false,
      response: enabled ? liteNoStoreJson({ error: "not_configured" }, 503) : hidden(),
    };
  }

  const requireEntitlement = !qaMode && process.env.HIVRA_LITE_REQUIRE_ENTITLEMENT === "1";
  const entitlement = requireEntitlement ? await resolveLiteAgentEntitlement(userId) : null;
  if (entitlement && !entitlement.allowed) {
    return {
      ok: false,
      response: liteNoStoreJson({ error: "holder_or_plan_required" }, 403),
    };
  }

  const preset =
    options.rateLimit ??
    (options.kind === "write" ? RATE_LIMIT_PRESETS.settingsWrite : RATE_LIMIT_PRESETS.messageWrite);
  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: options.routeKey,
    userId,
    limit: preset.limit,
    windowMs: preset.windowMs,
  });
  if (limited) return { ok: false, response: limited };

  return { ok: true, userId, qaMode, entitlement };
}
