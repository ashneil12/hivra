/**
 * Public `/hivra.txt` route handler: concise, plain-text product, pricing,
 * and agent quickstart summary built dynamically from canonical sources.
 *
 * Pure fiat (zero token/crypto copy regardless of viewer country), supports
 * GET and HEAD with identical headers and Content-Length, enforces per-IP rate
 * limiting, and returns 404 text/plain in standalone self-host mode.
 */

import { paidKvmSleepAvailable } from "@/lib/hivra/paid-kvm-sleep-availability";
import { buildHivraTxt } from "@/lib/hivra-txt";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { isNoIndexHost } from "@/lib/seo-host";
import { SITE_URL } from "@/lib/seo-urls";

export const dynamic = "force-dynamic";

const PUBLIC_CACHE_CONTROL = "public, max-age=0, s-maxage=60, stale-while-revalidate=300";
const PRIVATE_NO_STORE = "private, no-store";

function isRootInstallerEnabled(): boolean {
  const raw = process.env.HIVRA_ROOT_INSTALLER_ENABLED?.trim().toLowerCase();
  return raw === "true" || raw === "1";
}

function shouldTrustForwardedHeaders(): boolean {
  return process.env.HIVRA_TRUST_FORWARDED_HEADERS === "true" || process.env.VERCEL === "1";
}

function rightmostForwardedHost(request: Request): string | null {
  const forwardedHosts = (request.headers.get("x-forwarded-host") || "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  return forwardedHosts[forwardedHosts.length - 1] ?? null;
}

function isRequestNoIndexHost(request: Request, trustForwarded: boolean): boolean {
  if (trustForwarded && isNoIndexHost(rightmostForwardedHost(request))) {
    return true;
  }
  return isNoIndexHost(request.headers.get("host"));
}

async function handleHivraTxt(request: Request, isHead: boolean): Promise<Response> {
  if (isLocalAuthMode()) {
    const body = "Not Found\n";
    return new Response(isHead ? null : body, {
      status: 404,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": String(Buffer.byteLength(body, "utf8")),
        "Cache-Control": PRIVATE_NO_STORE,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  }

  const trustForwarded = shouldTrustForwardedHeaders();
  const noIndexHost = isRequestNoIndexHost(request, trustForwarded);
  const rate = enforceRateLimit(`hivra_txt:${getIP(request)}`, {
    limit: 120,
    windowMs: 60_000,
  });
  if (!rate.success) {
    const retryAfterSeconds = Math.max(1, Math.ceil((rate.retryAfterMs ?? 60_000) / 1000));
    const body = "Too Many Requests\n";
    const headers: Record<string, string> = {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(Buffer.byteLength(body, "utf8")),
      "Cache-Control": PRIVATE_NO_STORE,
      "Retry-After": String(retryAfterSeconds),
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    };
    if (noIndexHost) {
      headers["X-Robots-Tag"] = "noindex, nofollow";
    }
    return new Response(isHead ? null : body, {
      status: 429,
      headers,
    });
  }

  let paidSleep = false;
  let paidSleepFailed = false;
  try {
    paidSleep = await paidKvmSleepAvailable();
  } catch {
    paidSleep = false;
    paidSleepFailed = true;
  }

  const rootInstallerEnabled = isRootInstallerEnabled();
  const body = buildHivraTxt({
    siteUrl: SITE_URL,
    rootInstallerEnabled,
    paidSleep,
  });

  const isPrivate = noIndexHost || paidSleep || paidSleepFailed;
  const headers: Record<string, string> = {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Cache-Control": isPrivate ? PRIVATE_NO_STORE : PUBLIC_CACHE_CONTROL,
    Vary: trustForwarded ? "Host, X-Forwarded-Host" : "Host",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
  if (noIndexHost) {
    headers["X-Robots-Tag"] = "noindex, nofollow";
  }

  return new Response(isHead ? null : body, {
    status: 200,
    headers,
  });
}

export async function GET(request: Request): Promise<Response> {
  return handleHivraTxt(request, false);
}

export async function HEAD(request: Request): Promise<Response> {
  return handleHivraTxt(request, true);
}
