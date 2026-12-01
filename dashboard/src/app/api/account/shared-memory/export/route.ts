export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { exportBrainToMarkdownBundle } from "@/lib/agent-network/brain-markdown";
import { listBrainPages } from "@/lib/agent-network/brain-store";
import { isAgentNetworkEnabled } from "@/lib/agent-network/flag";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, handleApiError } from "@/lib/api-response";
import { supabaseAdmin } from "@/lib/supabase";

export async function GET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isAgentNetworkEnabled()) {
      return apiError("Shared Memory is not enabled on this deployment.", 403);
    }
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);

    let bundle;
    if (!org?.id) {
      bundle = exportBrainToMarkdownBundle([]);
    } else {
      const orgId = String(org.id);
      const sources = ["org"];
      const { data: principals } = await supabaseAdmin
        .from("hivra_principals")
        .select("id")
        .eq("org_id", orgId);
      if (Array.isArray(principals)) {
        for (const p of principals) {
          if (typeof p?.id === "string" && p.id) {
            sources.push(`agent/${p.id}`);
          }
        }
      }
      const pages = await listBrainPages(supabaseAdmin, {
        orgId,
        sources,
        includeArchived: false,
        limit: 10000,
      });
      const activePages = pages.filter((p) => p.status === "active");
      bundle = exportBrainToMarkdownBundle(activePages);
    }

    return new NextResponse(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": 'attachment; filename="hivra-shared-memory-export.json"',
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
