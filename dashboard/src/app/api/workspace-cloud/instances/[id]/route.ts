import { NextResponse } from "next/server";
import { isSameOriginRequest } from "@/lib/self-host/request-origin";
export const runtime = "nodejs";

import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { supabaseAdmin } from "@/lib/supabase";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { destroyWorkspaceCloudAgent } from "@/lib/services/workspace-cloud-provisioner";

const ROUTE = "/api/workspace-cloud/instances/[id]";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PatchSchema = z.object({ name: z.string().trim().min(1).max(60) });

/** Rename a Workspace Cloud agent. Owner + lane scoped. */
async function handlePATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE });
    if (!supabaseAdmin) return apiError("Database not configured", 500, undefined, undefined, { route: ROUTE });
    const { id } = await params;
    if (!UUID_RE.test(id)) return apiError("Invalid agent ID", 400, undefined, undefined, { route: ROUTE });
    if (!enforceRateLimit(`wc_instance_patch_${userId}_${getIP(req)}`, { limit: 30, windowMs: 60_000 }).success) {
      return apiError("Too Many Requests", 429, undefined, undefined, { route: ROUTE });
    }

    const parsed = PatchSchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError(parsed.error.issues[0].message, 400, undefined, undefined, { route: ROUTE });

    const { data, error } = await supabaseAdmin
      .from("hermes_instances")
      .update({ name: parsed.data.name, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId)
      .eq("product_surface", "workspace_cloud")
      .neq("status", "deleted")
      .select("id, name")
      .maybeSingle();

    if (error) return apiError("Rename failed", 500, { code: error.code }, undefined, { route: ROUTE });
    if (!data) return apiError("Agent not found", 404, undefined, undefined, { route: ROUTE });

    return apiSuccess(data);
  } catch (err) {
    return handleApiError(err);
  }
}

/** Delete a Workspace Cloud agent (VM + caddy site + row). Owner-scoped. */
async function handleDELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401, undefined, undefined, { route: ROUTE });
    const { id } = await params;
    if (!UUID_RE.test(id)) return apiError("Invalid agent ID", 400, undefined, undefined, { route: ROUTE });
    if (!enforceRateLimit(`wc_instance_delete_${userId}_${getIP(req)}`, { limit: 10, windowMs: 60_000 }).success) {
      return apiError("Too Many Requests", 429, undefined, undefined, { route: ROUTE });
    }
    const result = await destroyWorkspaceCloudAgent({ instanceId: id, userId });
    if (!result.ok) return apiError(result.error, result.status, undefined, undefined, { route: ROUTE });
    return apiSuccess({ deleted: true });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handlePATCH(request, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function DELETE(request: Request, context: { params: Promise<{ id: string }> }) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handleDELETE(request, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
