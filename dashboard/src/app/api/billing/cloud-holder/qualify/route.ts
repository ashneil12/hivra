export const runtime = "nodejs";
export const dynamic = "force-dynamic";

import { auth } from "@clerk/nextjs/server";
import { NextResponse } from "next/server";

import { enforceAuthenticatedRouteRateLimit, RATE_LIMIT_PRESETS } from "@/lib/authenticated-rate-limit";
import {
  claimCloudStarterAllowance,
  evaluateAndRecordCloudHolderEligibility,
} from "@/lib/billing/cloud-holder-eligibility";
import {
  getLatestTokenHoldingSnapshot,
  getTokenVerificationWallet,
} from "@/lib/billing/token-holdings";
import { primaryPlatformToken } from "@/lib/billing/token-registry";
import { resolveTokenGeoBlock } from "@/lib/compliance/token-geo-gate";
import { isTokenGeoPolicyActive } from "@/lib/compliance/token-geo-policy";
import { tokenGeoBlockedResponse } from "@/lib/compliance/token-geo-response";

/**
 * Evaluates the user's verified wallet against Starter ($5) and Builder ($25)
 * thresholds, locks qualifying_quantity on first qualification, and optionally
 * claims the one-time $1.00 starter inference allowance.
 *
 * Geo-policy decision is passed straight into the evaluator so blocked geos
 * cannot start a new qualification while existing locked rows remain protected.
 */
export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: "unauthorized" }, { status: 401 });

  const limited = enforceAuthenticatedRouteRateLimit(req, {
    routeKey: "cloud_holder_qualify",
    userId,
    ...RATE_LIMIT_PRESETS.settingsWrite,
  });
  if (limited) return limited;

  let claimAllowance = false;
  try {
    const raw = await req.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw) as { claimAllowance?: unknown };
      claimAllowance = parsed.claimAllowance === true;
    }
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const geo = await resolveTokenGeoBlock(req, { userId });
  const geoCtx = {
    source: "billing/cloud-holder/qualify",
    route: "/api/billing/cloud-holder/qualify",
    method: "POST",
    userId,
  };
  const token = primaryPlatformToken();
  const wallet = await getTokenVerificationWallet(userId);
  if (!wallet?.address) {
    if (geo.blocked) return tokenGeoBlockedResponse(geo, geoCtx);
    return NextResponse.json({ error: "verified_wallet_required" }, { status: 409 });
  }

  const snapshot = await getLatestTokenHoldingSnapshot(userId, token.address);
  const balanceRaw = snapshot?.balanceRaw ? BigInt(snapshot.balanceRaw) : 0n;

  const evaluation = await evaluateAndRecordCloudHolderEligibility({
    userId,
    walletAddress: wallet.address,
    balanceRaw,
    token,
    ...(isTokenGeoPolicyActive() ? { tokenGeo: geo } : {}),
  });

  if (evaluation.geoBlocked && !evaluation.highestActiveTier) {
    if (geo.blocked) return tokenGeoBlockedResponse(geo, geoCtx);
    return NextResponse.json({ error: "token_geo_blocked" }, { status: 403 });
  }
  if (evaluation.walletConflict) {
    return NextResponse.json({ error: "wallet_claimed_by_another_account" }, { status: 409 });
  }

  let allowanceClaim = null;
  if (claimAllowance && evaluation.highestActiveTier) {
    allowanceClaim = await claimCloudStarterAllowance({
      userId,
      walletAddress: wallet.address,
      geoDecision: geo,
    });
  }

  return NextResponse.json(
    {
      tier: evaluation.highestActiveTier,
      grandfathered: evaluation.grandfathered,
      geoBlocked: evaluation.geoBlocked,
      allowanceClaim,
    },
    { headers: { "cache-control": "no-store" } },
  );
}
