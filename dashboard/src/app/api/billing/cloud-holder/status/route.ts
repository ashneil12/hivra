export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import { getLiveCloudHolderThresholds } from "@/lib/billing/cloud-holder-eligibility";
import {
  CLOUD_HOLDER_TIER_TERMS,
  PER_BOX_HOLDER_SEAT_RELEASES_128GB,
} from "@/lib/billing/cloud-holder-tiers";
import { formatRawTokenBalance } from "@/lib/billing/token-holdings";
import { getPrimaryPlatformToken } from "@/lib/billing/token-registry";
import { resolveLiteAgentEntitlement } from "@/lib/lite-agents/entitlement";

/**
 * Read-only status of the signed-in user's Starter ($5) / Builder ($25)
 * cloud-holder access, live USD-priced thresholds, and $1 starter allowance.
 * Starts no new qualification or payment.
 */
export async function GET(request: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const limited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "cloud_holder_status",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  const token = getPrimaryPlatformToken();
  const entitlement = await resolveLiteAgentEntitlement(userId);

  let liveThresholds: {
    starterDisplay: string;
    builderDisplay: string;
    priceUsd: string;
    priceFetchedAt: string;
  } | null = null;
  try {
    const live = await getLiveCloudHolderThresholds({ token });
    liveThresholds = {
      starterDisplay: formatRawTokenBalance(live.starter.amount, token.decimals),
      builderDisplay: formatRawTokenBalance(live.builder.amount, token.decimals),
      priceUsd: live.priceUsd,
      priceFetchedAt: live.priceFetchedAt.toISOString(),
    };
  } catch {
    // Live price gate unavailable: return null thresholds rather than stale numbers.
  }

  return NextResponse.json(
    {
      token: { key: token.key, displayUnit: token.displayUnit },
      entitlement,
      terms: CLOUD_HOLDER_TIER_TERMS,
      perBoxSeats128Gb: PER_BOX_HOLDER_SEAT_RELEASES_128GB,
      liveThresholds,
    },
    { headers: { "cache-control": "no-store" } },
  );
}
