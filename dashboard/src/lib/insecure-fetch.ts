import { Agent, EnvHttpProxyAgent } from "undici";
import { resolveEnvProxyConfig } from "@/lib/outbound-proxy";
import {
  privateNetworkSafeLookup,
  ssrfSafeFetch,
  ssrfSafeLookup,
} from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

/**
 * Legacy gateway fetch wrapper.
 *
 * TLS verification is enabled unconditionally unless the operator explicitly
 * opts in to insecure mode with `ALLOW_INSECURE_GATEWAY_TLS=true`. That is a
 * break-glass escape hatch for boxes whose ACME issuance is permanently
 * broken — nothing else should need it. Managed `<ip>.sslip.io` gateways get
 * real Let's Encrypt certs from their Caddy site label, so they verify like
 * any other host; an sslip box that fails verification is unreachable either
 * way during issuance, and a permanently unverifiable one is broken, not
 * something to silently MITM-proxy forever.
 */
function shouldAllowInsecureGatewayTls(): boolean {
  return process.env.ALLOW_INSECURE_GATEWAY_TLS === "true";
}

function allowPrivateGatewayNetwork(): boolean {
  return process.env.HIVRA_AUTH_MODE?.trim().toLowerCase() === "local";
}

type RequestInitWithDispatcher = RequestInit & {
  dispatcher?: Agent | EnvHttpProxyAgent;
};

export const insecureAgent = new Agent({
  connect: {
    rejectUnauthorized: false,
    lookup: ssrfSafeLookup,
  },
});

const insecureLocalAgent = new Agent({
  connect: {
    rejectUnauthorized: false,
    lookup: privateNetworkSafeLookup,
  },
});

let insecureProxyCache: { key: string; agent: EnvHttpProxyAgent } | null = null;
function getInsecureProxyAgent(
  config: { httpProxy?: string; httpsProxy?: string; cacheKey: string },
  allowPrivateNetwork: boolean,
): EnvHttpProxyAgent {
  const cacheKey = `${config.cacheKey}|private=${allowPrivateNetwork ? "1" : "0"}`;
  if (insecureProxyCache && insecureProxyCache.key === cacheKey) {
    return insecureProxyCache.agent;
  }
  const prev = insecureProxyCache?.agent;
  const next = new EnvHttpProxyAgent({
    httpProxy: config.httpProxy,
    httpsProxy: config.httpsProxy,
    connect: {
      rejectUnauthorized: false,
      lookup: allowPrivateNetwork ? privateNetworkSafeLookup : ssrfSafeLookup,
    },
    requestTls: {
      rejectUnauthorized: false,
    },
  });
  insecureProxyCache = { key: cacheKey, agent: next };
  if (prev) void prev.close().catch(() => {});
  return next;
}

function redactUrlForError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

export async function fetchWithInsecureTLS(
  url: string,
  options: RequestInit = {}
): Promise<Response> {
  const safeRedirect: RequestRedirect = options.redirect === "manual" ? "manual" : "error";
  if (typeof window !== "undefined") {
    return fetch(url, { ...options, redirect: safeRedirect });
  }

  const allowPrivateNetwork = allowPrivateGatewayNetwork();
  if (!shouldAllowInsecureGatewayTls()) {
    return ssrfSafeFetch(url, { ...options, redirect: safeRedirect }, { allowPrivateNetwork });
  }

  const safety = checkOutboundUrlSafety(url, { allowPrivateNetwork });
  if (!safety.ok) {
    throw new Error(`ssrf_blocked:${safety.reason ?? "unsafe_url"} (${redactUrlForError(url)})`);
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`ssrf_blocked:unsupported_protocol (${redactUrlForError(url)})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`ssrf_blocked:embedded_credentials (${redactUrlForError(url)})`);
  }

  const { dispatcher: _ignoredDispatcher, ...restOptions } = options as RequestInitWithDispatcher;
  void _ignoredDispatcher;

  const proxyConfig = resolveEnvProxyConfig();
  const isPrivateOrLocalTarget =
    allowPrivateNetwork && !checkOutboundUrlSafety(url, { allowPrivateNetwork: false }).ok;
  return fetch(parsed.toString(), {
    ...restOptions,
    redirect: safeRedirect,
    dispatcher:
      proxyConfig && !isPrivateOrLocalTarget
        ? getInsecureProxyAgent(proxyConfig, allowPrivateNetwork)
        : allowPrivateNetwork
          ? insecureLocalAgent
          : insecureAgent,
  } as RequestInitWithDispatcher);
}
