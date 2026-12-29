import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from "node:dns";
import { Agent, EnvHttpProxyAgent } from "undici";
import { resolveEnvProxyConfig } from "@/lib/outbound-proxy";
import {
  checkOutboundUrlSafety,
  isAllowedReservedAddressReason,
  reservedAddressReason,
} from "@/lib/url-safety";

/**
 * SSRF-hardened fetch for probing user-supplied endpoints.
 *
 * `checkOutboundUrlSafety` rejects URLs whose host is a *literal* private IP,
 * but a hostname can still DNS-rebind to a private address between validation
 * and connection. This helper closes that gap by validating the resolved
 * address at *connect* time: it installs a custom `lookup` on the undici
 * connector that resolves the hostname, refuses the connection if ANY
 * resolved address is disallowed, and otherwise hands undici exactly the
 * addresses it just validated — so the socket connects to a checked IP with
 * no time-of-check/time-of-use window.
 *
 * When `NODE_USE_ENV_PROXY=1` and `HTTP_PROXY`/`HTTPS_PROXY` are configured
 * (e.g. inside an isolated container behind an egress proxy), requests route
 * through `EnvHttpProxyAgent` with `connect.lookup` enforced so any `NO_PROXY`
 * direct fallback still validates resolved addresses.
 */

class BlockedAddressError extends Error {
  constructor(hostname: string, address: string, reason: string) {
    super(`ssrf_blocked:${reason} (${hostname} -> ${address})`);
    this.name = "BlockedAddressError";
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number,
) => void;

function createSafeLookup(allowPrivateNetwork: boolean) {
  return function safeLookup(
    hostname: string,
    options: LookupOptions,
    callback: LookupCallback,
  ): void {
    dnsLookup(hostname, { ...options, all: true, verbatim: true }, (err, addresses) => {
      if (err) {
        callback(err, []);
        return;
      }
      const list: LookupAddress[] = Array.isArray(addresses) ? addresses : [];
      if (list.length === 0) {
        callback(
          Object.assign(new Error(`ssrf_blocked:no_address (${hostname})`), {
            code: "ENOTFOUND",
          }) as NodeJS.ErrnoException,
          [],
        );
        return;
      }
      for (const entry of list) {
        const reason = reservedAddressReason(entry.address);
        if (reason && !isAllowedReservedAddressReason(reason, allowPrivateNetwork)) {
          callback(
            new BlockedAddressError(hostname, entry.address, reason) as NodeJS.ErrnoException,
            [],
          );
          return;
        }
      }
      if (options?.all) {
        callback(null, list);
        return;
      }
      callback(null, list[0].address, list[0].family);
    });
  };
}

/**
 * net/undici-compatible lookup that fails closed on any private/reserved
 * resolved address. Exported for unit testing.
 */
export const ssrfSafeLookup = createSafeLookup(false);

/**
 * net/undici-compatible lookup for self-hosted private-network mode: allows
 * RFC1918/CGNAT/ULA LAN targets while still blocking loopback, unspecified,
 * link-local/cloud-metadata, multicast, benchmarking, and reserved ranges.
 */
export const privateNetworkSafeLookup = createSafeLookup(true);

const ssrfSafeAgent = new Agent({
  connect: {
    lookup: ssrfSafeLookup,
  },
});

const privateNetworkSafeAgent = new Agent({
  connect: {
    lookup: privateNetworkSafeLookup,
  },
});

const proxyAgentCache = new Map<string, EnvHttpProxyAgent>();

function getProxyAgent(
  config: { httpProxy?: string; httpsProxy?: string; cacheKey: string },
  allowPrivateNetwork: boolean,
): EnvHttpProxyAgent {
  const key = `${config.cacheKey}|private=${allowPrivateNetwork ? "1" : "0"}`;
  const existing = proxyAgentCache.get(key);
  if (existing) {
    return existing;
  }
  const next = new EnvHttpProxyAgent({
    httpProxy: config.httpProxy,
    httpsProxy: config.httpsProxy,
    connect: {
      lookup: allowPrivateNetwork ? privateNetworkSafeLookup : ssrfSafeLookup,
    },
  });
  proxyAgentCache.set(key, next);
  return next;
}

function directSslipAddress(hostname: string): string | null {
  const match = /^([0-9]{1,3})-([0-9]{1,3})-([0-9]{1,3})-([0-9]{1,3})\.sslip\.io$/.exec(hostname);
  if (!match) return null;
  const address = match.slice(1).map(Number).join(".");
  return match.slice(1).every((octet, index) => Number(octet) <= 255 && String(Number(octet)) === match[index + 1])
    && !reservedAddressReason(address) ? address : null;
}

/** Direct provider access never trusts public DNS for its sslip hostname. The
 * URL host remains unchanged for TLS SNI/Host verification, while connect is
 * pinned to the exact IPv4 encoded by the immutable access binding. */
export function directSslipSafeLookup(hostname: string, options: LookupOptions, callback: LookupCallback): void {
  const address = directSslipAddress(hostname);
  if (!address) {
    callback(Object.assign(new Error("direct_sslip_address_invalid"), { code: "ENOTFOUND" }) as NodeJS.ErrnoException, []);
    return;
  }
  if (options?.all) callback(null, [{ address, family: 4 }]);
  else callback(null, address, 4);
}

const directSslipSafeAgent = new Agent({ connect: { lookup: directSslipSafeLookup } });

type RequestInitWithDispatcher = RequestInit & { dispatcher?: Agent | EnvHttpProxyAgent };

export function redactUrlForBlockedError(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

/**
 * Drop-in `fetch` that routes through {@link ssrfSafeAgent} (or
 * {@link privateNetworkSafeAgent} when `allowPrivateNetwork` is true, or a
 * proxy-aware `EnvHttpProxyAgent` whose direct `NO_PROXY` fallback still runs
 * the connect-time lookup guard).
 */
export async function ssrfSafeFetch(
  url: string,
  options: RequestInit = {},
  policy?: { allowPrivateNetwork?: boolean },
): Promise<Response> {
  const allowPrivateNetwork = policy?.allowPrivateNetwork === true;
  const safeUrlLabel = redactUrlForBlockedError(url);
  // Node's net.connect skips custom lookup for literal IPs, so enforce URL/IP safety upfront too.
  const safety = checkOutboundUrlSafety(url, { allowPrivateNetwork });
  if (!safety.ok) {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, safety.reason ?? "unsafe_url");
  }
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, "unsupported_protocol");
  }
  if (parsed.username || parsed.password) {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, "embedded_credentials");
  }
  if (options.redirect === "follow") {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, "redirect_follow_disallowed");
  }

  const { dispatcher: _ignoredDispatcher, ...restOptions } = options as RequestInitWithDispatcher;
  void _ignoredDispatcher;
  const redirect = options.redirect === "error" ? "error" : "manual";
  const proxyConfig = resolveEnvProxyConfig();
  const isPrivateOrLocalTarget = allowPrivateNetwork && !checkOutboundUrlSafety(url, { allowPrivateNetwork: false }).ok;

  const dispatcher =
    proxyConfig && !isPrivateOrLocalTarget
      ? getProxyAgent(proxyConfig, allowPrivateNetwork)
      : allowPrivateNetwork
        ? privateNetworkSafeAgent
        : ssrfSafeAgent;

  return fetch(parsed.toString(), {
    ...restOptions,
    redirect,
    dispatcher,
  } as RequestInitWithDispatcher);
}

export async function directSslipSafeFetch(url: string, options: RequestInit = {}): Promise<Response> {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("direct_sslip_protocol_invalid");
  }
  if (!directSslipAddress(parsed.hostname)) throw new Error("direct_sslip_address_invalid");
  const safeUrlLabel = redactUrlForBlockedError(url);
  if (parsed.username || parsed.password) {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, "embedded_credentials");
  }
  if (options.redirect === "follow") {
    throw new BlockedAddressError(safeUrlLabel, safeUrlLabel, "redirect_follow_disallowed");
  }
  const { dispatcher: _ignoredDispatcher, ...restOptions } = options as RequestInitWithDispatcher;
  void _ignoredDispatcher;
  return fetch(parsed.toString(), {
    ...restOptions,
    redirect: options.redirect === "error" ? "error" : "manual",
    dispatcher: directSslipSafeAgent,
  } as RequestInitWithDispatcher);
}
