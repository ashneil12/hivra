export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess } from "@/lib/api-response";
import { deleteLanHostNode } from "@/lib/infrastructure/lan-hosts";
import { readBearerToken } from "@/lib/self-host/session-token";
import { isSameOriginMutationRequest } from "../../connections/request-security";

function noStore(response: Response): Response {
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function DELETE(
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return noStore(apiError("Unauthorized", 401));
    if (!readBearerToken(request.headers.get("authorization")) && !isSameOriginMutationRequest(request)) {
      return noStore(apiError("Same-origin request required.", 403));
    }

    const { id } = await context.params;
    if (!/^[0-9a-f-]{36}$/i.test(id)) {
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
