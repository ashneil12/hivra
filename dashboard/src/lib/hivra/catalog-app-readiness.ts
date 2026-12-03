import "server-only";
import { trimTrailingSlashes } from "@/lib/string-utils";

import { HIVRA_BACKGROUND_HEADERS } from "@/lib/hivra/background-read";
import { getCatalogAppManifest } from "@/lib/hivra/catalog-manifests";
import { GITHUB_APP_ID } from "@/lib/hivra/github-deploy";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

const APP_PROBE_TIMEOUT_MS = 6_000;
const APP_WAIT_FAST_POLL_MS = 250;
const APP_WAIT_FAST_WINDOW_MS = 3_000;
const APP_WAIT_POLL_MS = 1_000;
const OPENBOT_SETUP_ACTION = 'action="/openbot/setup"';
const MAX_OPENBOT_BODY_CHARS = 8_192;

export type CatalogAppReadinessVerdict =
  | { ok: true }
  | { ok: false; retryable: true; failureCode: "app_starting" | "gateway_unreachable" };

export type DashboardAppProbeMode =
  | "entry-redirect"
  | "openbot-entry"
  | "direct-http"
  | "agent-zero-csrf";

export interface DashboardAppReadinessProbe {
  path: string;
  mode: DashboardAppProbeMode;
}

const FIRST_PARTY_DASHBOARD_PROBES: Readonly<Record<string, DashboardAppReadinessProbe>> = {
  openbot: { path: "/openbot/", mode: "openbot-entry" },
  nuphos: { path: "/nuphos/", mode: "entry-redirect" },
  openclaw: { path: "/openclaw/", mode: "direct-http" },
  aeon: { path: "/aeon/", mode: "direct-http" },
  hermes: { path: "/hermes/", mode: "direct-http" },
  "agent-zero": { path: "/agent-zero/api/csrf_token", mode: "agent-zero-csrf" },
};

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
 * Public readiness probe specification for any dashboard-surface agent type
 * whose upstream web runtime starts independently of bux-hivra-chat's `/healthz`.
 * DeepSeek Harness already gates `/healthz` on `DEEPSEEK_BROKER.ready()`, so it
 * does not need a separate probe here.
 */
export function dashboardAppReadinessProbeFor(
  agentType: string | null | undefined,
): DashboardAppReadinessProbe | null {
  if (!agentType || typeof agentType !== "string") return null;
  if (needsCatalogAppPublicReadiness(agentType)) {
    return { path: "/app/", mode: "entry-redirect" };
  }
  return FIRST_PARTY_DASHBOARD_PROBES[agentType] ?? null;
}

export function needsDashboardAppPublicReadiness(agentType: string | null | undefined): boolean {
  return dashboardAppReadinessProbeFor(agentType) !== null;
}

async function readBoundedText(response: Response): Promise<string> {
  if (typeof response.text !== "function") return "";
  try {
    const text = await response.text();
    return text.length > MAX_OPENBOT_BODY_CHARS ? text.slice(0, MAX_OPENBOT_BODY_CHARS) : text;
  } catch {
    return "";
  }
}

async function probeDashboardAppEndpoint(
  probe: DashboardAppReadinessProbe,
  chatUrl: string,
  apiToken: string | null | undefined,
  fetcher: typeof ssrfSafeFetch = ssrfSafeFetch,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<CatalogAppReadinessVerdict> {
  const unreachable = { ok: false, retryable: true, failureCode: "gateway_unreachable" } as const;
  const starting = { ok: false, retryable: true, failureCode: "app_starting" } as const;

  const cleanToken = typeof apiToken === "string" ? apiToken.trim() : "";
  if (!cleanToken) return unreachable;

  const cleanUrl = typeof chatUrl === "string" ? trimTrailingSlashes(chatUrl.trim()) : "";
  if (!cleanUrl) return unreachable;
  let origin: URL;
  try {
    origin = new URL(cleanUrl);
  } catch {
    return unreachable;
  }
  if (origin.protocol !== "https:" || origin.origin !== cleanUrl || !checkOutboundUrlSafety(origin.origin).ok) {
    return unreachable;
  }

  const externalSignal = options?.signal;
  if (externalSignal?.aborted) return unreachable;

  const timeoutMs = Math.max(250, options?.timeoutMs ?? APP_PROBE_TIMEOUT_MS);
  const controller = new AbortController();
  const onExternalAbort = () => controller.abort();
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher(`${origin.origin}${probe.path}`, {
      method: "GET",
      headers: { ...HIVRA_BACKGROUND_HEADERS, Authorization: `Bearer ${cleanToken}` },
      redirect: "manual",
      credentials: "omit",
      cache: "no-store",
      signal: controller.signal,
    });
    const status = response.status;
    const location = response.headers?.get?.("location") ?? "";

    if (controller.signal.aborted) {
      await response.body?.cancel?.().catch(() => undefined);
      return unreachable;
    }

    switch (probe.mode) {
      case "entry-redirect": {
        await response.body?.cancel?.().catch(() => undefined);
        if (status === 303 || ((status === 302 || status === 307) && location.startsWith("/"))) {
          return { ok: true };
        }
        if (status === 200 || status === 503) {
          return starting;
        }
        return unreachable;
      }
      case "openbot-entry": {
        if (status === 303 || ((status === 302 || status === 307) && location.startsWith("/"))) {
          await response.body?.cancel?.().catch(() => undefined);
          return { ok: true };
        }
        if (status === 200) {
          const body = await readBoundedText(response);
          return body.includes(OPENBOT_SETUP_ACTION) ? { ok: true } : starting;
        }
        await response.body?.cancel?.().catch(() => undefined);
        if (status === 503) {
          return starting;
        }
        return unreachable;
      }
      case "direct-http":
      case "agent-zero-csrf": {
        await response.body?.cancel?.().catch(() => undefined);
        if (status >= 200 && status < 400) {
          return { ok: true };
        }
        if (status === 502 || status === 503 || status === 504) {
          return starting;
        }
        return unreachable;
      }
      default: {
        const exhaustive: never = probe.mode;
        void exhaustive;
        return unreachable;
      }
    }
  } catch {
    return unreachable;
  } finally {
    clearTimeout(timeout);
    externalSignal?.removeEventListener("abort", onExternalAbort);
    controller.abort();
  }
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
  return probeDashboardAppEndpoint({ path: "/app/", mode: "entry-redirect" }, chatUrl, apiToken, fetcher);
}

/**
 * Verify that a dashboard-surface agent's web runtime is answering through
 * bux-hivra-chat before Hivra declares the computer running or awake.
 */
export async function verifyDashboardAppPublicRuntime(
  agentType: string | null | undefined,
  chatUrl: string,
  apiToken: string | null | undefined,
  fetcher: typeof ssrfSafeFetch = ssrfSafeFetch,
  options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<CatalogAppReadinessVerdict> {
  const probe = dashboardAppReadinessProbeFor(agentType);
  if (!probe) return { ok: true };
  return probeDashboardAppEndpoint(probe, chatUrl, apiToken, fetcher, options);
}

function waitDelay(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export async function waitForDashboardAppPublicRuntime(input: {
  agentType: string | null | undefined;
  chatUrl: string;
  apiToken: string | null | undefined;
  deadlineMs: number;
  signal?: AbortSignal;
  fastStart?: boolean;
  fetcher?: typeof ssrfSafeFetch;
  verifyImpl?: typeof verifyDashboardAppPublicRuntime;
}): Promise<{
  ok: boolean;
  ms: number;
  attempts: number;
  lastFailureCode?: "app_starting" | "gateway_unreachable";
}> {
  const startedAt = Date.now();
  const verify = input.verifyImpl ?? verifyDashboardAppPublicRuntime;
  const fastStart = input.fastStart !== false;
  let attempts = 0;
  let lastFailureCode: "app_starting" | "gateway_unreachable" | undefined;

  while (!input.signal?.aborted && Date.now() < input.deadlineMs) {
    attempts += 1;
    const remainingMs = input.deadlineMs - Date.now();
    if (remainingMs <= 0) break;
    const verdict = await verify(
      input.agentType,
      input.chatUrl,
      input.apiToken,
      input.fetcher,
      {
        timeoutMs: Math.min(APP_PROBE_TIMEOUT_MS, remainingMs),
        signal: input.signal,
      },
    );
    if (verdict.ok) {
      return { ok: true, ms: Date.now() - startedAt, attempts };
    }
    lastFailureCode = verdict.failureCode;
    const afterAttempt = Date.now();
    if (input.signal?.aborted || afterAttempt >= input.deadlineMs) break;
    const intervalMs = fastStart && afterAttempt - startedAt < APP_WAIT_FAST_WINDOW_MS
      ? APP_WAIT_FAST_POLL_MS
      : APP_WAIT_POLL_MS;
    await waitDelay(Math.min(intervalMs, input.deadlineMs - afterAttempt), input.signal);
  }

  return {
    ok: false,
    ms: Date.now() - startedAt,
    attempts,
    ...(lastFailureCode ? { lastFailureCode } : {}),
  };
}
