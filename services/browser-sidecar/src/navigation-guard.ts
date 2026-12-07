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

const BLOCKED_HOSTS = new Set<string>([
  "warden",
  "dashboard-sidecar",
  "autoheal",
  "official-dashboard",
  "browser-sidecar",
  "webui",
  "hermes-webui",
  "hermes-agent",
  // Cloud / hypervisor metadata endpoints.
  "169.254.169.254",
  "metadata.google.internal",
  "metadata.tencentyun.com",
  "instance-data",
]);

function stripBrackets(host: string): string {
  return host.replace(/^\[/, "").replace(/\]$/, "");
}

// If `host` is an IPv4-mapped IPv6 address (`::ffff:a.b.c.d` or its canonical
// hex `::ffff:7f00:1` form), return the embedded dotted IPv4; otherwise null.
function embeddedMappedIpv4(host: string): string | null {
  if (!host.startsWith("::ffff:")) return null;
  const tail = host.slice("::ffff:".length);
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(tail)) return tail;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!hex) return null;
  const high = Number.parseInt(hex[1], 16);
  const low = Number.parseInt(hex[2], 16);
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;
  return [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join(".");
}

function isLoopbackOrUnspecified(host: string): boolean {
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "127.0.0.1" || host.startsWith("127.")) return true;
  if (host === "::1" || host === "0:0:0:0:0:0:0:1") return true;
  if (host === "0.0.0.0" || host === "::" || host === "0:0:0:0:0:0:0:0") return true;
  return false;
}

// 169.254.0.0/16, fe80::/10 (IPv6 link-local), and fd00:ec2::254 (AWS IPv6 IMDS).
function isLinkLocal(host: string): boolean {
  if (/^169\.254\./.test(host)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(host)) return true;
  if (host === "fd00:ec2::254") return true;
  return false;
}

export function isBlockedNavigationHost(hostname: string): boolean {
  let lower = stripBrackets(hostname.toLowerCase().trim());
  while (lower.endsWith(".")) lower = lower.slice(0, -1);
  if (!lower) return true;
  // Resolve IPv4-mapped IPv6 so the v4 loopback/link-local rules apply to
  // `::ffff:127.0.0.1`, `::ffff:169.254.169.254`, etc.
  const candidate = embeddedMappedIpv4(lower) ?? lower;
  if (isLoopbackOrUnspecified(candidate)) return true;
  if (isLinkLocal(candidate)) return true;
  if (BLOCKED_HOSTS.has(candidate)) return true;
  if (BLOCKED_HOSTS.has(lower)) return true;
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
  request(): { resourceType(): string };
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
    if (response.request().resourceType() !== "document") return;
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
export async function installNavigationRouteGuard(ctx: GuardedContext): Promise<void> {
  await ctx.route("**/*", async (route) => {
    if (urlHostBlocked(route.request().url())) {
      await route.abort("blockedbyclient");
      return;
    }
    await route.fallback();
  });
  // WebSockets skip context.route and the same-origin rules, so a page could
  // otherwise talk to a WebSocket server on loopback or a sibling container.
  await ctx.routeWebSocket(/.*/, async (ws) => {
    if (urlHostBlocked(ws.url())) {
      await ws.close({ code: 1008, reason: "blocked destination" });
      return;
    }
    ws.connectToServer();
  });
}
