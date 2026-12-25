// SSRF navigation guard for the browser-sidecar.
//
// The sidecar drives a real browser inside the tenant VM's network namespace,
// so a /goto (or a flow `goto` step) must not be pointable at:
//  - loopback / the unspecified address (sidecar's own debug ports, sibling
//    sockets on lo),
//  - the cloud / hypervisor metadata endpoint (169.254.169.254 and the
//    link-local range it lives in),
//  - the docker-bridge names of sibling Hermes services (warden, the
//    dashboard sidecar, autoheal, the agent, etc.).
//
// RFC1918 ranges are INTENTIONALLY allowed — agents may legitimately drive a
// tenant-owned LAN service via this VM.
//
// The guard normalizes the host before matching so it can't be bypassed with
// IPv4-mapped IPv6 (`http://[::ffff:127.0.0.1]/`, `http://[::ffff:169.254.169.254]/`)
// or the unspecified address (`http://[::]/`), which Node's URL parser leaves
// as distinct hostnames that literal-string matching would miss.

import { readFileSync } from "node:fs";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { hostname as osHostname, networkInterfaces } from "node:os";

export const SIBLING_SERVICE_NAMES: readonly string[] = [
  "gateway",
  "warden",
  "dashboard-sidecar",
  "autoheal",
  "official-dashboard",
  "browser-sidecar",
  "webui",
  "hermes-webui",
  "hermes-agent",
];

export const DOCKER_INTERNAL_HOSTS: readonly string[] = [
  "host.docker.internal",
  "gateway.docker.internal",
  "host.containers.internal",
];

const BLOCKED_HOSTS = new Set<string>([
  ...SIBLING_SERVICE_NAMES,
  ...DOCKER_INTERNAL_HOSTS,
  // Cloud / hypervisor metadata endpoints.
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.tencentyun.com",
  "instance-data",
]);

const DOCKER_NETWORK_SUFFIXES: readonly string[] = [
  ".internal",
  ".local",
  ".hermes_net",
  ".default",
  ".bridge",
  ".docker",
  ".lan",
  ".home.arpa",
];

function getOwnContainerPrefix(): string | null {
  const envPrefix = process.env.HERMES_CONTAINER_PREFIX?.trim().toLowerCase();
  if (envPrefix) return envPrefix;
  try {
    const h = osHostname().toLowerCase().trim();
    if (h.endsWith("-browser-sidecar") && h.length > "-browser-sidecar".length) {
      return h.slice(0, -"-browser-sidecar".length);
    }
  } catch {}
  return null;
}

function getSearchDomains(): Set<string> {
  const domains = new Set<string>();
  try {
    const content = readFileSync("/etc/resolv.conf", "utf8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.split("#", 1)[0].trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts[0] === "search" || parts[0] === "domain") {
        for (const item of parts.slice(1)) {
          let dom = item.trim().toLowerCase();
          while (dom.endsWith(".")) dom = dom.slice(0, -1);
          if (dom) domains.add(dom);
        }
      }
    }
  } catch {}
  return domains;
}

interface OwnInterfaceInfo {
  hostnames: Set<string>;
  ipv4s: Set<string>;
  ipv6Keys: Set<string>;
}

function getOwnInterfaceInfo(): OwnInterfaceInfo {
  const hostnames = new Set<string>();
  const ipv4s = new Set<string>();
  const ipv6Keys = new Set<string>();
  try {
    const h = osHostname().toLowerCase().trim();
    if (h) hostnames.add(h);
  } catch {}
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!entries) continue;
      for (const entry of entries) {
        if (!entry?.address) continue;
        const clean = stripBrackets(entry.address.toLowerCase());
        const family = isIP(clean);
        if (family === 4) {
          ipv4s.add(clean);
        } else if (family === 6) {
          const words = expandIpv6Words(clean);
          if (words) ipv6Keys.add(words.join(":"));
        }
      }
    }
  } catch {}
  return { hostnames, ipv4s, ipv6Keys };
}

function stripBrackets(host: string): string {
  let out = host.replace(/^\[/, "").replace(/\]$/, "");
  const zoneIdx = out.indexOf("%");
  if (zoneIdx !== -1) out = out.slice(0, zoneIdx);
  while (out.endsWith(".")) out = out.slice(0, -1);
  return out;
}

function expandIpv6Words(host: string): number[] | null {
  if (!host.includes(":")) return null;
  let addr = host.toLowerCase();
  const lastColon = addr.lastIndexOf(":");
  if (addr.includes(".") && lastColon >= 0) {
    const v4Part = addr.slice(lastColon + 1);
    const octets = v4Part.split(".").map(Number);
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    addr = `${addr.slice(0, lastColon)}:${h1}:${h2}`;
  }
  const halves = addr.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  const full = [...left, ...Array<string>(missing).fill("0"), ...right];
  const words = full.map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? Number.parseInt(h, 16) : -1));
  return words.some((w) => w < 0) ? null : words;
}

function wordsToIpv4(hi: number, lo: number): string {
  return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff].join(".");
}

function isIpv4Blocked(ip: string, ownIpv4s?: Set<string>): boolean {
  if (ip === "127.0.0.1" || ip.startsWith("127.")) return true;
  if (ip === "0.0.0.0" || /^0\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (ownIpv4s?.has(ip)) return true;
  return false;
}

function isBlockedIpv6(host: string, own?: OwnInterfaceInfo): boolean {
  const w = expandIpv6Words(host);
  if (!w) return true;
  if (own?.ipv6Keys.has(w.join(":"))) return true;
  const zero0_4 = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0;
  // :: and ::1
  if (zero0_4 && w[5] === 0 && w[6] === 0 && (w[7] === 0 || w[7] === 1)) return true;
  // IPv4-mapped (::ffff:0:0/96) and IPv4-compatible (::/96, incl. WHATWG hex [::7f00:1], [::a9fe:a9fe])
  if (zero0_4 && (w[5] === 0xffff || w[5] === 0)) {
    if (isIpv4Blocked(wordsToIpv4(w[6], w[7]), own?.ipv4s)) return true;
  }
  // IPv4-translated SIIT (::ffff:0:0:0/96)
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0xffff && w[5] === 0) {
    if (isIpv4Blocked(wordsToIpv4(w[6], w[7]), own?.ipv4s)) return true;
  }
  // NAT64 well-known prefix (64:ff9b::/96) & local NAT64 (64:ff9b:1::/48)
  if (w[0] === 0x0064 && w[1] === 0xff9b) {
    if (w[2] === 0x0001) return true;
    if (w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && isIpv4Blocked(wordsToIpv4(w[6], w[7]), own?.ipv4s)) return true;
  }
  // Teredo (2001:0000::/32, RFC 4380)
  if (w[0] === 0x2001 && w[1] === 0x0000) return true;
  // 6to4 (2002::/16) embeds IPv4 in words 1..2
  if (w[0] === 0x2002 && isIpv4Blocked(wordsToIpv4(w[1], w[2]), own?.ipv4s)) return true;
  // Link-local fe80::/10
  if ((w[0] & 0xffc0) === 0xfe80) return true;
  // AWS IMDSv2 IPv6 fd00:ec2::254 in any compressed/expanded form
  if (w[0] === 0xfd00 && w[1] === 0x0ec2 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0 && w[6] === 0 && w[7] === 0x0254) {
    return true;
  }
  return false;
}

export function isBlockedNavigationHost(hostname: string): boolean {
  let lower = stripBrackets(hostname.toLowerCase().trim());
  while (lower.endsWith(".")) lower = lower.slice(0, -1);
  if (!lower) return true;
  if (lower === "localhost" || lower.endsWith(".localhost")) return true;
  const own = getOwnInterfaceInfo();
  if (isIP(lower) === 4) return isIpv4Blocked(lower, own.ipv4s);
  if (lower.includes(":")) return isBlockedIpv6(lower, own);
  if (BLOCKED_HOSTS.has(lower)) return true;
  if (own.hostnames.has(lower)) return true;
  if (isIP(lower) !== 0) return false;
  // Non-IP hostname rules (parity with agent-overlay/files/tools/venice_extras_tool.py):
  // block single-label container/service aliases, Docker/mDNS/internal suffixes,
  // underscore Docker-Compose network TLDs, container search-domain FQDNs, and
  // sibling `${containerName}-<service>.<net>` names while keeping legitimate
  // public domains (e.g. gateway.discord.gg, gateway.ai.cloudflare.com) and
  // RFC1918 LAN IP literals allowed.
  if (!lower.includes(".")) return true;
  for (const suffix of DOCKER_NETWORK_SUFFIXES) {
    if (lower.endsWith(suffix)) return true;
  }
  const firstDot = lower.indexOf(".");
  const firstLabel = lower.slice(0, firstDot);
  const restLabels = lower.slice(firstDot + 1);
  const lastLabel = lower.slice(lower.lastIndexOf(".") + 1);
  if (lastLabel.includes("_")) return true;
  const ownPrefix = getOwnContainerPrefix();
  if (ownPrefix && (firstLabel === ownPrefix || firstLabel.startsWith(`${ownPrefix}-`))) {
    return true;
  }
  if (firstLabel.startsWith("agent-")) {
    for (const svc of SIBLING_SERVICE_NAMES) {
      if (firstLabel.endsWith(`-${svc}`)) return true;
    }
  }
  if (BLOCKED_HOSTS.has(firstLabel) && getSearchDomains().has(restLabels)) {
    return true;
  }
  return false;
}

export type NavigationBlockCode = "INVALID_URL" | "UNSUPPORTED_SCHEME" | "BLOCKED_DESTINATION";

export class BlockedNavigationError extends Error {
  constructor(public readonly code: NavigationBlockCode) {
    super(code);
    this.name = "BlockedNavigationError";
  }
}

// Parse + validate a navigation target exactly the way the /goto route does,
// so the flow runner's `goto` step enforces the same policy. Throws
// BlockedNavigationError on rejection; returns the parsed URL on success.
export function assertNavigationAllowed(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new BlockedNavigationError("INVALID_URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BlockedNavigationError("UNSUPPORTED_SCHEME");
  }
  if (isBlockedNavigationHost(parsed.hostname)) {
    throw new BlockedNavigationError("BLOCKED_DESTINATION");
  }
  return parsed;
}

// Structural slices of Playwright's Request/Response, so the redirect walk is
// testable without a browser.
export interface GuardedRequest {
  url(): string;
  redirectedFrom(): GuardedRequest | null;
  response(): Promise<GuardedResponse | null>;
}
export interface GuardedResponse {
  request(): GuardedRequest;
  serverAddr(): Promise<{ ipAddress: string; port: number } | null>;
}
export interface GuardedPage {
  goto(url: string): Promise<GuardedResponse | null | undefined | void>;
  url(): string;
}

const NETWORK_PROTOCOLS = new Set(["http:", "https:", "ws:", "wss:"]);

function urlHostBlocked(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false; // about:blank, data: etc. have no host to reach
  }
  if (!NETWORK_PROTOCOLS.has(parsed.protocol)) return false;
  return isBlockedNavigationHost(parsed.hostname);
}

// The pre-flight check above sees only the URL the caller asked for. The
// browser then follows HTTP redirects on its own, so a public URL that answers
// `302 Location: http://169.254.169.254/...` (or a name that resolves to
// 127.0.0.1) would land the page on a blocked target. Walk the whole redirect
// chain the navigation actually took and check every hop's URL and the IP the
// browser really connected to.
export async function navigationChainBlockCode(
  response: GuardedResponse | null | undefined,
  finalUrl: string,
): Promise<NavigationBlockCode | null> {
  if (urlHostBlocked(finalUrl)) return "BLOCKED_DESTINATION";
  let req: GuardedRequest | null = response ? response.request() : null;
  while (req) {
    if (urlHostBlocked(req.url())) return "BLOCKED_DESTINATION";
    const res = await req.response().catch(() => null);
    const addr = res ? await res.serverAddr().catch(() => null) : null;
    if (addr?.ipAddress && isBlockedNavigationHost(addr.ipAddress)) return "BLOCKED_DESTINATION";
    req = req.redirectedFrom();
  }
  return null;
}

// Navigate with the full policy: pre-flight URL check, then the redirect-chain
// check. A page that ended up somewhere blocked is sent to about:blank before
// the error is thrown, so no later /screenshot or /text call can read it. The
// chain check also runs when goto throws (a timeout on a page whose `load`
// never fires), since the page may still be sitting on the blocked URL.
export async function gotoWithNavigationGuard(page: GuardedPage, rawUrl: string): Promise<void> {
  assertNavigationAllowed(rawUrl);
  parkedPages.delete(page);
  let response: GuardedResponse | null = null;
  let navigationError: unknown = null;
  try {
    response = (await page.goto(rawUrl)) || null;
  } catch (err) {
    navigationError = err;
  }
  const code = parkedPages.has(page)
    ? "BLOCKED_DESTINATION"
    : await navigationChainBlockCode(response, page.url());
  if (code) {
    await page.goto("about:blank").catch(() => undefined);
    throw new BlockedNavigationError(code);
  }
  if (navigationError) throw navigationError;
}

// Pages the watchdog below parked since their last guarded goto.
const parkedPages = new WeakSet<object>();

export interface WatchedFrame {
  url(): string;
}
export interface WatchedResponse {
  url?(): string;
  request(): { resourceType(): string; url?(): string };
  serverAddr(): Promise<{ ipAddress: string; port: number } | null>;
}
export interface WatchedPage {
  goto(url: string): Promise<unknown>;
  on(event: "framenavigated", listener: (frame: WatchedFrame) => void): unknown;
  on(event: "response", listener: (response: WatchedResponse) => void): unknown;
}

// Last line of defence for what neither the route guard nor the post-goto
// check sees in time: an HTTP redirect hop that commits after goto already
// gave up (a timeout), or a public name that resolved to a blocked address.
// When any frame commits a blocked URL, or a document arrives from a blocked
// IP, the page is parked on about:blank straight away, before the agent's next
// /screenshot or /text call can read it.
export function installPageNavigationWatchdog(page: WatchedPage): void {
  let parking = false;
  const park = () => {
    parkedPages.add(page);
    if (parking) return;
    parking = true;
    void page
      .goto("about:blank")
      .catch(() => undefined)
      .finally(() => {
        parking = false;
      });
  };
  page.on("framenavigated", (frame) => {
    if (urlHostBlocked(frame.url())) park();
  });
  page.on("response", (response) => {
    const resUrl = typeof response.url === "function"
      ? response.url()
      : typeof response.request?.().url === "function"
        ? response.request().url!()
        : "";
    if (resUrl && urlHostBlocked(resUrl)) {
      park();
      return;
    }
    void response
      .serverAddr()
      .then((addr) => {
        if (addr?.ipAddress && isBlockedNavigationHost(addr.ipAddress)) park();
      })
      .catch(() => undefined);
  });
}

// Structural slice of Playwright's BrowserContext.route, for the same reason.
export interface GuardedRoute {
  request(): { url(): string };
  abort(errorCode?: string): Promise<void>;
  fallback(): Promise<void>;
}
export interface GuardedWebSocketRoute {
  url(): string;
  close(options?: { code?: number; reason?: string }): Promise<void>;
  connectToServer(): unknown;
}
export interface GuardedContext {
  route(url: string, handler: (route: GuardedRoute) => Promise<void>): Promise<unknown>;
  routeWebSocket(url: RegExp, handler: (ws: GuardedWebSocketRoute) => Promise<void>): Promise<unknown>;
}

// Request-layer guard for everything the page itself starts after /goto: a
// meta refresh, a script setting `location`, an iframe or a subresource
// pointed at loopback, the metadata address or a sibling service. Playwright
// does not call route handlers for HTTP redirect hops, which is why
// gotoWithNavigationGuard keeps its redirect-chain check as well.
async function urlResolvesToBlockedHost(rawUrl: string): Promise<boolean> {
  if (urlHostBlocked(rawUrl)) return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (!NETWORK_PROTOCOLS.has(parsed.protocol)) return false;
  const host = stripBrackets(parsed.hostname.toLowerCase().trim());
  if (!host || isIP(host) !== 0) return false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const records = await Promise.race([
      dnsLookup(host, { all: true }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out")), 5_000);
        timer.unref?.();
      }),
    ]);
    for (const rec of records) {
      if (isBlockedNavigationHost(rec.address)) return true;
    }
  } catch {
    // Non-existent / offline / slow domains will fail in Chromium or be caught by serverAddr watchdog.
  } finally {
    if (timer) clearTimeout(timer);
  }
  return false;
}

export async function installNavigationRouteGuard(ctx: GuardedContext): Promise<void> {
  await ctx.route("**/*", async (route) => {
    try {
      if (await urlResolvesToBlockedHost(route.request().url())) {
        await route.abort("blockedbyclient");
        return;
      }
      await route.fallback();
    } catch {
      // Ignore Target closed / already handled errors during page or context teardown.
    }
  });
  // WebSockets skip context.route and the same-origin rules, so a page could
  // otherwise talk to a WebSocket server on loopback or a sibling container.
  await ctx.routeWebSocket(/.*/, async (ws) => {
    try {
      if (await urlResolvesToBlockedHost(ws.url())) {
        await ws.close({ code: 1008, reason: "blocked destination" });
        return;
      }
      ws.connectToServer();
    } catch {
      // Ignore Target closed errors during teardown.
    }
  });
}
