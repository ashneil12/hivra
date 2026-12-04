import { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { z } from "zod";

import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isProTierUser } from "@/lib/billing/pro-tier";
import { redactSensitiveCommandOutput } from "@/lib/command-output-redaction";
import {
  buildCustomServiceEndpointUrl,
  buildStarterServiceFile,
  createStoredCustomService,
  CUSTOM_SERVICE_STARTERS,
  getPublicCustomServices,
  getStoredCustomServices,
  MAX_CUSTOM_SERVICES_PER_INSTANCE,
  toPublicCustomService,
  validateCustomServiceInput,
} from "@/lib/custom-services";
import { sshExec } from "@/lib/hetzner/ssh";
import {
  buildCustomServicesProbeScript,
  parseCustomServicesProbeOutput,
  type CustomServiceProbeResult,
} from "@/lib/services/custom-services-sync";
import { resolveInstanceIpv4 } from "@/lib/services/instance-orchestrator";
import { supabaseAdmin } from "@/lib/supabase";
import {
  applyCustomServicesChange,
  getInstanceSshOptions,
  loadOwnedCustomServicesInstance,
  resolveGatewayBaseUrl,
} from "./_shared";

export const dynamic = "force-dynamic";

const CreateCustomServiceSchema = z.object({
  name: z.string().min(1).max(64),
  slug: z.string().min(1).max(32),
  port: z.coerce.number().int(),
  startCommand: z.string().max(1000).optional().nullable(),
  workingDir: z.string().max(256).optional().nullable(),
  enabled: z.boolean().optional(),
  scaffoldStarter: z.enum(CUSTOM_SERVICE_STARTERS).optional(),
});

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);

    const { id } = await params;
    const instance = await loadOwnedCustomServicesInstance(id, userId);
    if (!instance) return apiError("Instance not found", 404);

    const [tierCheck] = await Promise.all([isProTierUser(userId)]);
    const services = getPublicCustomServices(instance.config);
    const gatewayBaseUrl = resolveGatewayBaseUrl(instance);

    const wantProbe = new URL(request.url).searchParams.get("probe") === "1";
    let liveStatus: Record<string, CustomServiceProbeResult> | undefined;
    let probeError: string | undefined;

    if (wantProbe) {
      if (instance.status !== "running") {
        probeError = `Computer is ${instance.status}; start it before checking live status.`;
      } else if (services.length > 0 && supabaseAdmin) {
        const ipv4 = await resolveInstanceIpv4(instance, supabaseAdmin);
        if (!ipv4) {
          probeError = "Computer has no reachable IPv4 address.";
        } else {
          const sshOptions = getInstanceSshOptions(instance);
          const probeResult = await sshExec(
            ipv4,
            buildCustomServicesProbeScript({
              containerName: `agent-${instance.id}`,
              services,
            }),
            { timeoutMs: 20_000, ...(sshOptions ?? {}) },
          );
          if (probeResult.ok) {
            const parsed = parseCustomServicesProbeOutput(probeResult.stdout);
            liveStatus = Object.fromEntries(
              Object.entries(parsed).map(([slug, entry]) => [
                slug,
                {
                  listening: entry.listening,
                  loopbackOnly: entry.loopbackOnly === true,
                  logTail: redactSensitiveCommandOutput(entry.logTail, 2000),
                },
              ]),
            );
          } else {
            probeError = "Could not reach the computer to check live service status.";
          }
        }
      }
    }

    return apiSuccess({
      eligible: tierCheck.ok,
      eligibilityReason: tierCheck.ok ? null : (tierCheck.reason ?? "tier_below_pro"),
      tier: tierCheck.tier,
      instanceStatus: instance.status,
      gatewayBaseUrl,
      maxServices: MAX_CUSTOM_SERVICES_PER_INSTANCE,
      services: services.map((svc) => ({
        ...svc,
        endpointUrl: buildCustomServiceEndpointUrl(gatewayBaseUrl, svc.slug),
      })),
      ...(liveStatus !== undefined ? { liveStatus } : {}),
      ...(probeError ? { probeError } : {}),
    });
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

    const tierCheck = await isProTierUser(userId);
    if (!tierCheck.ok) {
      return apiError(
        "Custom services are included with Pro, Power, and Command plans.",
        403,
      );
    }

    const parsed = CreateCustomServiceSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message ?? "Invalid service payload", 400);
    }

    const { id } = await params;
    const instance = await loadOwnedCustomServicesInstance(id, userId);
    if (!instance) return apiError("Instance not found", 404);

    const existing = getStoredCustomServices(instance.config);
    const validation = validateCustomServiceInput(parsed.data, existing);
    if (!validation.ok) {
      return apiError(validation.error, 400);
    }

    const { stored, token } = createStoredCustomService(validation.value);
    const nextStoredServices = [...existing, stored];
    const starterFile = parsed.data.scaffoldStarter
      ? buildStarterServiceFile(parsed.data.scaffoldStarter)
      : undefined;

    const applied = await applyCustomServicesChange({
      instance,
      nextStoredServices,
      allowSupervisorUpgrade: true,
      ...(starterFile
        ? {
            scaffold: {
              workingDir: stored.workingDir ?? "/workspace",
              filename: starterFile.filename,
              content: starterFile.content,
            },
          }
        : {}),
    });
    if (!applied.ok) {
      return apiError(applied.error, applied.status);
    }

    const gatewayBaseUrl = resolveGatewayBaseUrl(instance);
    const endpointUrl = buildCustomServiceEndpointUrl(gatewayBaseUrl, stored.slug);

    return apiSuccess(
      {
        service: {
          ...toPublicCustomService(stored),
          endpointUrl,
        },
        authToken: token,
        endpointUrl,
        supervisorUpgraded: applied.supervisorUpgraded,
        starterScaffolded: applied.starterScaffolded,
      },
      201,
    );
  } catch (error) {
    return handleApiError(error);
  }
}
