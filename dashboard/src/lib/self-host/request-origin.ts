function normalizedOrigin(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function getAllowedRequestOrigins(request: Request): Set<string> {
  const requestUrl = new URL(request.url);
  const allowed = new Set([requestUrl.origin]);
  const forwardedHosts = (request.headers.get("x-forwarded-host") || "").split(",").map((s) => s.trim()).filter(Boolean);
  const forwardedHost = forwardedHosts[forwardedHosts.length - 1];
  const hostHeader = request.headers.get("host")?.trim();
  // x-forwarded-host is only meaningful when the last proxy rewrote it. Use
  // the rightmost proxy-appended hop, and only when the platform overwrites it
  // (Vercel) or the operator opted in via HIVRA_TRUST_FORWARDED_HEADERS.
  const trustForwarded =
    process.env.HIVRA_TRUST_FORWARDED_HEADERS === "true" || process.env.VERCEL === "1";
  const host = trustForwarded ? forwardedHost || hostHeader : hostHeader;
  const forwardedProtos = (request.headers.get("x-forwarded-proto") || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  const rawForwardedProto = forwardedProtos[forwardedProtos.length - 1];
  const reqProto = requestUrl.protocol.replace(/:$/, "");
  const protocol = trustForwarded
    ? (rawForwardedProto || reqProto)
    : (reqProto === "http" && rawForwardedProto === "https" ? "https" : reqProto);
  if (host && /^[A-Za-z0-9.:[\]-]+$/.test(host) && (protocol === "http" || protocol === "https")) {
    const publicOrigin = normalizedOrigin(`${protocol}://${host}`);
    if (publicOrigin) allowed.add(publicOrigin);
  }
  return allowed;
}

export function isSameOriginRequest(request: Request): boolean {
  const originHeader = request.headers.get("origin");
  if (!originHeader) {
    const secFetchSite = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
    return !secFetchSite || secFetchSite === "same-origin" || secFetchSite === "none";
  }
  const origin = normalizedOrigin(originHeader);
  if (!origin) return false;
  return getAllowedRequestOrigins(request).has(origin);
}

export function isSecureCookieRequest(request: Request): boolean {
  if (process.env.NEXT_PUBLIC_APP_URL?.trim().toLowerCase().startsWith("https://")) return true;
  try {
    if (new URL(request.url).protocol === "https:") return true;
  } catch {
    // Ignore malformed request URLs and fall through to forwarded proto check.
  }
  const proto = request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim().toLowerCase();
  return proto === "https";
}

export const isHttpsRequest = isSecureCookieRequest;
