export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 180;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";
import { apiError, apiSuccess } from "@/lib/api-response";
import { hasStrictJsonContentType, isSameOriginMutationRequest, readBoundedJson } from "@/app/api/infrastructure/connections/request-security";
import { executeGvisorComputerCommand, GvisorComputerError } from "@/lib/hivra/gvisor-computer-service";
import { touchHivraAgentLastActivity } from "@/lib/hivra/agent-last-activity";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { supabaseAdmin } from "@/lib/supabase";

const Input = z.object({ argv: z.array(z.string().min(1).max(4096)).min(1).max(32) }).strict()
  .refine(value => value.argv.reduce((size, item) => size + Buffer.byteLength(item), 0) <= 16 * 1024);

async function handlePOST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const { userId } = await auth(); if (!userId) return apiError("Unauthorized", 401);
  const rateLimit = enforceAuthenticatedRouteRateLimit(request, { routeKey: "hivra_gvisor_exec", userId, limit: 20, windowMs: 60_000 });
  if (rateLimit) return rateLimit;
  if (request.nextUrl.search || !isSameOriginMutationRequest(request)) return apiError("Open this Computer terminal from Hivra.", 403);
  if (!hasStrictJsonContentType(request)) return apiError("Send command arguments as JSON.", 415);
  const body = await readBoundedJson(request, 20 * 1024, 5_000);
  const parsed = body.ok ? Input.safeParse(body.body) : null;
  if (!parsed?.success) return apiError("Send a bounded command and arguments.", 400);
  try {
    const agentId = (await context.params).id;
    const result = await executeGvisorComputerCommand(userId, agentId, parsed.data.argv);
    await touchHivraAgentLastActivity(supabaseAdmin, { agentId, userId });
    return apiSuccess({ result });
  }
  catch (error) {
    if (error instanceof GvisorComputerError) return apiError(error.message,
      error.code === "not_found" ? 404 : error.code === "plan_required" ? 402
        : error.code === "conflict" ? 409 : 503, undefined, { code: error.code });
    return apiError("The sandbox command could not be confirmed.", 500);
  }
}

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const res = await handlePOST(request, context);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
