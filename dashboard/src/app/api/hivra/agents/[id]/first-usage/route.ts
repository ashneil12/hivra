export const runtime = "nodejs";

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { touchHivraAgentLastActivity } from "@/lib/hivra/agent-last-activity";
import { supabaseAdmin } from "@/lib/supabase";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 500);
    // A malformed id can never match a computer: a 404, not a database error.
    if (!UUID.test(id)) return apiError("Agent not found", 404);

    const { data, error } = await supabaseAdmin
      .from("hivra_agents")
      .update({ first_usage_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId)
      .is("first_usage_at", null)
      .select("id");

    if (error) return apiError("Could not stamp first usage", 500);
    const stamped = (data?.length ?? 0) === 1;
    if (stamped) {
      await touchHivraAgentLastActivity(supabaseAdmin, { agentId: id, userId });
    }
    return apiSuccess({ stamped });
  } catch (err) {
    return handleApiError(err);
  }
}
