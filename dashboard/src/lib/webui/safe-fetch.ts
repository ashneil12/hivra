import { fetchWithInsecureTLS } from "@/lib/insecure-fetch";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

export function isLocalAuthMode(): boolean {
  return process.env.HIVRA_AUTH_MODE?.trim().toLowerCase() === "local";
}

export function filterSafeWebUiCandidates(rawCandidates: string[]): string[] {
  const allowPrivateNetwork = isLocalAuthMode();
  const safeCandidates = rawCandidates.filter(
    (candidate) => checkOutboundUrlSafety(candidate, { allowPrivateNetwork }).ok,
  );
  // Keep only safe candidates when at least one exists (so a private Proxmox
  // instanceIpv4 fallback does not mask a real HTTPS error with ssrf_blocked).
  // If all candidates are unsafe, return rawCandidates so ssrfSafeFetch fails closed.
  return safeCandidates.length > 0 ? safeCandidates : rawCandidates;
}

export function fetchSafeWebUiUrl(url: string, init: RequestInit): Promise<Response> {
  const allowPrivateNetwork = isLocalAuthMode();
  const safeRedirect: RequestRedirect = init.redirect === "manual" ? "manual" : "error";
  const reqInit: RequestInit = { ...init, redirect: safeRedirect };
  return url.startsWith("https://")
    ? fetchWithInsecureTLS(url, reqInit)
    : ssrfSafeFetch(url, reqInit, { allowPrivateNetwork });
}
