import "server-only";

import { getCatalogAppManifest } from "@/lib/hivra/catalog-manifests";
import { GITHUB_APP_ID } from "@/lib/hivra/github-deploy";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

const APP_PROBE_TIMEOUT_MS = 6_000;

export type CatalogAppReadinessVerdict =
  | { ok: true }
  | { ok: false; retryable: true; failureCode: "app_starting" | "gateway_unreachable" };

/**
 * True when an agent type runs a containerized or loopback web app behind
 * bux-hivra-chat's `/app/` entry (all universal catalog apps with a web surface
 * plus BYO GitHub deploys). CLI-only catalog apps without a webService skip
 * this gate because they have no `/app/` endpoint.
 */
export function needsCatalogAppPublicReadiness(agentType: string | null | undefined): boolean {
  if (!agentType || typeof agentType !== "string") return false;
  if (agentType === GITHUB_APP_ID) return true;
  const manifest = getCatalogAppManifest(agentType);
  if (!manifest) return false;
  if (manifest.runtime.kind === "cli-web") {
    return Boolean(manifest.runtime.webService);
  }
  return true;
}

/**
 * Verify that a catalog-app or GitHub-app container is genuinely answering HTTP
 * requests on its computer before Hivra flips the row to `running` and emails
 * the owner.
 *
 * bux-hivra-chat's `/app/` entry probes `127.0.0.1:<hostPort><healthPath>`:
 *   - 303 See Other (Location: /) when the app answered HTTP 200..399
 *   - 200 OK ("Starting <name>...") while the container is still starting
 */
export async function verifyCatalogAppPublicRuntime(
  chatUrl: string,
  apiToken: string | null | undefined,
  fetcher: typeof ssrfSafeFetch = ssrfSafeFetch,
): Promise<CatalogAppReadinessVerdict> {
  const unreachable = { ok: false, retryable: true, failureCode: "gateway_unreachable" } as const;
  const starting = { ok: false, retryable: true, failureCode: "app_starting" } as const;

  const cleanToken = typeof apiToken === "string" ? apiToken.trim() : "";
  if (!cleanToken) return unreachable;

  let origin: URL;
  try {
    origin = new URL(chatUrl);
  } catch {
    return unreachable;
  }
  if (origin.protocol !== "https:" || origin.origin !== chatUrl || !checkOutboundUrlSafety(origin.origin).ok) {
    return unreachable;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), APP_PROBE_TIMEOUT_MS);
  try {
    const response = await fetcher(`${origin.origin}/app/`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cleanToken}` },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    const status = response.status;
    const location = response.headers.get("location") ?? "";
    await response.body?.cancel().catch(() => undefined);

    if (controller.signal.aborted) return unreachable;
    if (status === 303 || ((status === 302 || status === 307) && location.startsWith("/"))) {
      return { ok: true };
    }
    if (status === 200) {
      return starting;
    }
    return unreachable;
  } catch {
    return unreachable;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}
