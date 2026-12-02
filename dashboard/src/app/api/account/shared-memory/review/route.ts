export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { runBrainCuratorScan } from "@/lib/agent-network/brain-dream-curator";
import {
  getOrgBrainConfig,
  listBrainProposals,
  resolveBrainProposal,
} from "@/lib/agent-network/brain-store";
import type { BrainProposalStatus } from "@/lib/agent-network/brain-types";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const VALID_STATUSES: ReadonlySet<string> = new Set([
  "pending",
  "approved",
  "rejected",
  "undone",
]);

async function resolveOptedInPersonalOrg(userId: string): Promise<{ orgId: string } | null> {
  if (!supabaseAdmin) return null;
  const { data: org, error: orgError } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();

  if (orgError) {
    throw new AgentNetworkError("Failed to look up personal organization", 500);
  }
  if (!org?.id) return null;

  const orgId = String(org.id);
  const config = await getOrgBrainConfig(supabaseAdmin, orgId);
  if (!config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
    return null;
  }
  return { orgId };
}

export async function GET(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const statusParam = req.nextUrl.searchParams.get("status")?.trim() || null;
    if (statusParam && !VALID_STATUSES.has(statusParam)) {
      return apiError(
        "Invalid `status` filter. Expected pending, approved, rejected, or undone.",
        400
      );
    }

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      return apiSuccess({
        proposals: [],
        counts: { pending: 0, approved: 0, rejected: 0, undone: 0 },
      });
    }

    const allProposals = await listBrainProposals(supabaseAdmin, {
      orgId: optedInOrg.orgId,
      limit: 200,
    });

    const counts: Record<BrainProposalStatus, number> = {
      pending: 0,
      approved: 0,
      rejected: 0,
      undone: 0,
    };
    for (const proposal of allProposals) {
      if (proposal.status in counts) {
        counts[proposal.status] += 1;
      }
    }

    const proposals = statusParam
      ? allProposals.filter((p) => p.status === statusParam)
      : allProposals;

    return apiSuccess({ proposals, counts });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Request body must be a JSON object", 400);
    }

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      return apiError("Enable Shared Memory before reviewing proposals.", 400);
    }
    const { orgId } = optedInOrg;

    const record = body as Record<string, unknown>;
    const action = record.action;

    if (action === "scan") {
      const result = await runBrainCuratorScan(supabaseAdmin, orgId);
      return apiSuccess({
        action: "scan",
        created: result.created,
        scannedPages: result.scannedPages,
        scannedEpisodes: result.scannedEpisodes,
      });
    }

    if (action === "approve" || action === "reject" || action === "undo") {
      const proposalId =
        typeof record.proposalId === "string" ? record.proposalId.trim() : "";
      if (!proposalId || !UUID_RE.test(proposalId)) {
        return apiError("`proposalId` must be a valid UUID.", 400);
      }

      const proposal = await resolveBrainProposal(supabaseAdmin, {
        orgId,
        proposalId,
        decision: action,
        actorUserId: userId,
      });

      return apiSuccess({ action, proposal });
    }

    return apiError(
      "Invalid `action`. Expected 'scan', 'approve', 'reject', or 'undo'.",
      400
    );
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
