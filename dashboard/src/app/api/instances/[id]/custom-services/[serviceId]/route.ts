import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import {
  UpdateCustomServiceInputSchema,
  deleteCustomServiceForUser,
  updateCustomServiceForUser,
} from "@/lib/services/custom-services-service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; serviceId: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const parsed = UpdateCustomServiceInputSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message ?? "Invalid service update", 400);
    }

    const { id, serviceId } = await params;
    const result = await updateCustomServiceForUser(userId, id, serviceId, parsed.data);
    if (!result.ok) {
      return apiError(result.error, result.status);
    }

    const response = apiSuccess(result.data);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string; serviceId: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const { id, serviceId } = await params;
    const result = await deleteCustomServiceForUser(userId, id, serviceId);
    if (!result.ok) {
      return apiError(result.error, result.status);
    }

    return apiSuccess({ deletedId: result.data.deletedId });
  } catch (error) {
    return handleApiError(error);
  }
}
