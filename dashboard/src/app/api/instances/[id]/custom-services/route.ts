import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import {
  CreateCustomServiceInputSchema,
  createCustomServiceForUser,
  listCustomServicesForUser,
} from "@/lib/services/custom-services-service";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const { id } = await params;
    const wantProbe = new URL(request.url).searchParams.get("probe") === "1";
    if (wantProbe) {
      const rateLimit = enforceAuthenticatedRouteRateLimit(request, {
        routeKey: "instance_custom_service_probe",
        userId,
        limit: 15,
        windowMs: 60_000,
      });
      if (rateLimit) return rateLimit;
    }
    const result = await listCustomServicesForUser(userId, id, { probe: wantProbe });
    if (!result.ok) {
      return apiError(result.error, result.status);
    }

    return apiSuccess(result.data);
  } catch (error) {
    return handleApiError(error);
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const parsed = CreateCustomServiceInputSchema.safeParse(
      await request.json().catch(() => null),
    );
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message ?? "Invalid service payload", 400);
    }

    const { id } = await params;
    const result = await createCustomServiceForUser(userId, id, parsed.data);
    if (!result.ok) {
      return apiError(result.error, result.status);
    }

    const response = apiSuccess(result.data, 201);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
