export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { hasCliScope, isDirectCliTokenRequest, resolveHubUserId } from "@/lib/infrastructure/cli-auth";

import { apiError, apiSuccess } from "@/lib/api-response";
import {
  LanHostConcurrencyError,
  LanHostPolicyViolationError,
  isSafeAgentWorkspaceJail,
} from "@/lib/infrastructure/lan-host-policy";
import {
  LanHostSettingsPatchSchema,
  deleteLanHostNode,
  updateLanHostSettings,
} from "@/lib/infrastructure/lan-hosts";

import {
  hasStrictJsonContentType,
  isSameOriginMutationRequest,
  MAX_CAPACITY_REQUEST_BODY_BYTES,
  readBoundedJson,
} from "../../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }

    const { id } = await context.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return noStore(apiError("Invalid host identifier.", 400));
    }

    const deleted = await deleteLanHostNode(userId, id);
    if (!deleted) {
      return noStore(apiError("Home host not found.", 404));
    }

    return noStore(apiSuccess({ deleted: true, id }));
  } catch (error) {
    return noStore(
      apiError(
        error instanceof Error ? error.message : "Failed to remove home host.",
        500,
      ),
    );
  }
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const resolved = await resolveHubUserId(request);
    const userId = resolved?.userId ?? null;
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!hasCliScope(resolved, "hosts:write")) return noStore(apiError("Token lacks hosts:write scope.", 403));
    if (!isDirectCliTokenRequest(request, resolved) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }
    if (!hasStrictJsonContentType(request)) {
      return noStore(apiError("Content-Type must be application/json.", 415));
    }

    const { id } = await context.params;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return noStore(apiError("Invalid host identifier.", 400));
    }
    const parsed = await readBoundedJson(request, MAX_CAPACITY_REQUEST_BODY_BYTES);
    if (!parsed.ok) return noStore(apiError("Invalid settings payload.", 400));

    const validated = LanHostSettingsPatchSchema.safeParse(parsed.body);
    if (!validated.success) return noStore(apiError("Invalid host settings.", 400));

    if (resolved?.authMethod === "cli_token") {
      const p = validated.data;
      const weakensSecurity =
        p.allowAgents === true ||
        p.allowRemoteCommands === true ||
        p.allowScreenStream === true ||
        p.lanDiscoverable === true ||
        p.agentIsolationMode === "host" ||
        (p.agentEgressPolicy !== undefined && p.agentEgressPolicy !== "offline") ||
        p.agentSubnetCidr !== undefined ||
        p.workspaceRoot !== undefined ||
        p.maxAgentCpu !== undefined ||
        p.maxAgentMemoryGb !== undefined ||
        p.nasMountPoint !== undefined;
      if (weakensSecurity) {
        return noStore(
          apiError(
            "CLI tokens cannot re-enable paused agents or weaken host isolation; change this from the Hivra dashboard.",
            403,
          ),
        );
      }
    }

    const updated = await updateLanHostSettings(userId, id, validated.data, {
      enforceCliHardeningOnly: resolved?.authMethod === "cli_token",
    });
    if (!updated) return noStore(apiError("Host node not found.", 404));
    return noStore(apiSuccess({ host: updated }));
  } catch (error) {
    if (error instanceof LanHostPolicyViolationError) {
      return noStore(apiError(error.message, 403));
    }
    if (error instanceof LanHostConcurrencyError) {
      return noStore(apiError(error.message, 409));
    }
    const message = error instanceof Error ? error.message : "Failed to update host settings.";
    return noStore(apiError(message, 500));
  }
}
