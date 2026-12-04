import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isProTierUser } from "@/lib/billing/pro-tier";
import {
  buildCustomServiceEndpointUrl,
  getStoredCustomServices,
  mintCustomServiceToken,
  toPublicCustomService,
  validateCustomServiceInput,
  type StoredCustomService,
} from "@/lib/custom-services";
import {
  applyCustomServicesChange,
  loadOwnedCustomServicesInstance,
  resolveGatewayBaseUrl,
} from "../_shared";

export const dynamic = "force-dynamic";

const UpdateCustomServiceSchema = z
  .object({
    name: z.string().min(1).max(64).optional(),
    slug: z.string().min(1).max(32).optional(),
    port: z.coerce.number().int().optional(),
    startCommand: z.string().max(1000).optional().nullable(),
    workingDir: z.string().max(256).optional().nullable(),
    enabled: z.boolean().optional(),
    rotateToken: z.boolean().optional(),
    restart: z.boolean().optional(),
  })
  .refine(
    (v) =>
      v.name !== undefined ||
      v.slug !== undefined ||
      v.port !== undefined ||
      v.startCommand !== undefined ||
      v.workingDir !== undefined ||
      v.enabled !== undefined ||
      v.rotateToken === true ||
      v.restart === true,
    { message: "No custom service changes were provided." },
  );

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string; serviceId: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const parsed = UpdateCustomServiceSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message ?? "Invalid service update", 400);
    }

    const isDisableOnly =
      parsed.data.enabled === false &&
      parsed.data.name === undefined &&
      parsed.data.slug === undefined &&
      parsed.data.port === undefined &&
      parsed.data.startCommand === undefined &&
      parsed.data.workingDir === undefined &&
      parsed.data.rotateToken !== true &&
      parsed.data.restart !== true;

    if (!isDisableOnly) {
      const tierCheck = await isProTierUser(userId);
      if (!tierCheck.ok) {
        return apiError(
          "Custom services are included with Pro, Power, and Command plans.",
          403,
        );
      }
    }

    const { id, serviceId } = await params;
    const instance = await loadOwnedCustomServicesInstance(id, userId);
    if (!instance) return apiError("Instance not found", 404);

    const existing = getStoredCustomServices(instance.config);
    const target = existing.find((svc) => svc.id === serviceId);
    if (!target) return apiError("Custom service not found", 404);

    const mergedInput = {
      name: parsed.data.name ?? target.name,
      slug: parsed.data.slug ?? target.slug,
      port: parsed.data.port ?? target.port,
      startCommand:
        parsed.data.startCommand === undefined ? target.startCommand : parsed.data.startCommand,
      workingDir:
        parsed.data.workingDir === undefined ? target.workingDir : parsed.data.workingDir,
      enabled: parsed.data.enabled ?? target.enabled,
    };

    const validation = validateCustomServiceInput(mergedInput, existing, {
      excludeId: target.id,
    });
    if (!validation.ok) {
      return apiError(validation.error, 400);
    }

    let rotatedToken: string | undefined;
    let authTokenEncrypted = target.authTokenEncrypted;
    let tokenPrefix = target.tokenPrefix;
    if (parsed.data.rotateToken) {
      const minted = mintCustomServiceToken();
      rotatedToken = minted.token;
      authTokenEncrypted = minted.encrypted;
      tokenPrefix = minted.tokenPrefix;
    }

    const nextRestartNonce = parsed.data.restart
      ? Date.now().toString(36)
      : target.restartNonce;

    const updatedService: StoredCustomService = {
      id: target.id,
      slug: validation.value.slug,
      name: validation.value.name,
      port: validation.value.port,
      ...(validation.value.startCommand ? { startCommand: validation.value.startCommand } : {}),
      workingDir: validation.value.workingDir,
      enabled: validation.value.enabled,
      ...(nextRestartNonce ? { restartNonce: nextRestartNonce } : {}),
      authTokenEncrypted,
      tokenPrefix,
      createdAt: target.createdAt,
      updatedAt: new Date().toISOString(),
    };

    const nextStoredServices = existing.map((svc) =>
      svc.id === target.id ? updatedService : svc,
    );

    const applied = await applyCustomServicesChange({
      instance,
      nextStoredServices,
      allowSupervisorUpgrade: true,
    });
    if (!applied.ok) {
      return apiError(applied.error, applied.status);
    }

    const gatewayBaseUrl = resolveGatewayBaseUrl(instance);
    const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, updatedService.slug);

    return apiSuccess({
      service: {
        ...toPublicCustomService(updatedService),
        endpointUrl,
      },
      endpointUrl,
      ...(rotatedToken ? { authToken: rotatedToken } : {}),
      ...(parsed.data.restart ? { restarted: true } : {}),
      supervisorUpgraded: applied.supervisorUpgraded,
    });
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
    const instance = await loadOwnedCustomServicesInstance(id, userId);
    if (!instance) return apiError("Instance not found", 404);

    const existing = getStoredCustomServices(instance.config);
    const target = existing.find((svc) => svc.id === serviceId);
    if (!target) return apiError("Custom service not found", 404);

    const nextStoredServices = existing.filter((svc) => svc.id !== serviceId);
    const applied = await applyCustomServicesChange({
      instance,
      nextStoredServices,
      allowSupervisorUpgrade: false,
    });
    if (!applied.ok) {
      return apiError(applied.error, applied.status);
    }

    return apiSuccess({ deletedId: serviceId });
  } catch (error) {
    return handleApiError(error);
  }
}
