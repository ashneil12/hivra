import { isSameOriginRequest } from "@/lib/self-host/request-origin";
import { NextResponse, type NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { parseStaleServiceReport, planStaleServiceRestart } from "@/lib/infrastructure/stale-services";
import { log as logger } from "@/lib/logger";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import {
  scanActionablePackageCves,
  type ActionableCveFinding,
  type PackageUpdateCandidate,
} from "@/lib/security/cve-scanner";
import {
  isLocalAuthMode,
  requireLocalJwtSecret,
  SELF_HOST_SESSION_COOKIE,
} from "@/lib/self-host/config";
import { readCookieValue, verifyLocalSessionToken } from "@/lib/self-host/session-token";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** @hivra-audit audited event=infrastructure.host_security_scan */

async function resolveUserId(request: NextRequest): Promise<string | null> {
  if (isLocalAuthMode()) {
    const cookieToken = readCookieValue(request.headers.get("cookie"), SELF_HOST_SESSION_COOKIE);
    const claims = await verifyLocalSessionToken({
      token: cookieToken,
      secret: requireLocalJwtSecret(),
    });
    return claims?.sub ?? null;
  }
  const session = await auth();
  return session.userId ?? null;
}

async function handlePOST(request: NextRequest) {
  const userId = await resolveUserId(request);
  if (!userId) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const rateLimited = enforceAuthenticatedRouteRateLimit(request, {
    routeKey: "infrastructure_host_security_scan",
    userId,
    limit: 15,
    windowMs: 60_000,
  });
  if (rateLimited) return rateLimited;

  const raw = await readBoundedText(request, 65_536);
  if (!raw.ok) return NextResponse.json({ error: raw.error }, { status: raw.status });

  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw.text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return NextResponse.json({ error: "Invalid JSON." }, { status: 400 });
  }

  const ecosystem = typeof body.ecosystem === "string" ? body.ecosystem.trim().slice(0, 64) : "";
  const rawUpdates = Array.isArray(body.packageUpdates) ? body.packageUpdates : [];
  const packageUpdates: PackageUpdateCandidate[] = rawUpdates
    .filter((u): u is Record<string, unknown> => Boolean(u && typeof u === "object"))
    .slice(0, 500)
    .map((u) => ({
      name: String(u.name ?? "").trim(),
      installedVersion: String(u.installedVersion ?? "").trim(),
      candidateVersion: String(u.candidateVersion ?? "").trim(),
    }));

  let actionableCves: ActionableCveFinding[] = [];
  let cveError: string | null = null;
  if (ecosystem && packageUpdates.length > 0) {
    try {
      actionableCves = await scanActionablePackageCves(packageUpdates, { ecosystem });
    } catch (err) {
      cveError = err instanceof Error ? err.message : "OSV lookup failed.";
    }
  }

  const includeDisruptive = Array.isArray(body.includeDisruptive)
    ? body.includeDisruptive.filter((u): u is string => typeof u === "string")
    : [];
  const parsedStale = body.staleServices ? parseStaleServiceReport(body.staleServices) : null;
  const staleServicePlan = parsedStale ? planStaleServiceRestart(parsedStale, { includeDisruptive }) : null;

  logger.info("infrastructure.host_security_scan", {
    source: "infrastructure/host-security-scan",
    userId,
    cveCount: actionableCves.length,
    staleRestartCount: staleServicePlan?.restartUnits.length ?? 0,
  });

  return NextResponse.json(
    {
      actionableCves,
      ...(cveError ? { cveError } : {}),
      staleServicePlan,
      scannedAt: new Date().toISOString(),
    },
    { status: 200 },
  );
}

export async function POST(request: NextRequest) {
  if (!isSameOriginRequest(request)) {
    const denied = NextResponse.json({ error: "Same-origin request required." }, { status: 403 });
    denied.headers.set("Cache-Control", "no-store");
    return denied;
  }
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
