import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import {
  DEFAULT_STANDBY_POOL_MIN_VMS_PER_HOST,
  UNIVERSAL_STANDBY_POOL_CLASS,
} from "@/lib/hivra/standby-two-disk-kvm";
import {
  isUniversalStandbyEnabled,
  readUniversalStandbySlots,
  resolveUniversalBaseImageSha256,
} from "@/lib/hivra/universal-standby-store";

export const maxDuration = 60;

function authorizeCron(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET?.trim() ?? "";
  if (!secret) return false;
  const header = req.headers.get("authorization") ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  const provided = match?.[1]?.trim() ?? "";
  if (!provided || provided.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(secret));
}

function configuredStandbyHosts(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env.HIVRA_UNIVERSAL_STANDBY_HOSTS?.trim() || env.PROXMOX_HOST?.trim() || "";
  return raw
    .split(",")
    .map((h) => h.trim())
    .filter(Boolean);
}

export async function POST(req: NextRequest) {
  try {
    if (!authorizeCron(req)) return apiError("Unauthorized", 401);
    if (!isUniversalStandbyEnabled()) {
      return apiSuccess({
        enabled: false,
        poolClass: UNIVERSAL_STANDBY_POOL_CLASS,
        hosts: [],
      });
    }

    const baseImageSha256 = resolveUniversalBaseImageSha256();
    const targetMin = Math.max(
      1,
      Number.parseInt(process.env.HIVRA_UNIVERSAL_STANDBY_MIN_PER_HOST ?? "", 10) ||
        DEFAULT_STANDBY_POOL_MIN_VMS_PER_HOST,
    );
    const hosts = configuredStandbyHosts();
    const summary = await Promise.all(
      hosts.map(async (host) => {
        const readySlots = await readUniversalStandbySlots(host, "ready");
        const stagingSlots = await readUniversalStandbySlots(host, "staging");
        const deficit = Math.max(0, targetMin - (readySlots.length + stagingSlots.length));
        return {
          host,
          readyCount: readySlots.length,
          stagingCount: stagingSlots.length,
          targetMin,
          deficit,
          baseImageConfigured: Boolean(baseImageSha256),
        };
      }),
    );

    return apiSuccess({
      enabled: true,
      poolClass: UNIVERSAL_STANDBY_POOL_CLASS,
      baseImageConfigured: Boolean(baseImageSha256),
      hosts: summary,
    });
  } catch (err) {
    return handleApiError(err);
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
