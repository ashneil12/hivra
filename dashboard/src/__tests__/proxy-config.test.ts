import fs from "node:fs";
import path from "node:path";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";

jest.mock("@clerk/nextjs/server", () => ({
  clerkMiddleware: jest.fn((handler: unknown) => handler),
  createRouteMatcher: jest.fn(() => () => false),
}));

jest.mock("@/lib/protected-routes", () => ({
  isProtectedPath: jest.fn(() => false),
  PROTECTED_ROUTE_MATCHERS: [],
}));

const API_ROUTES_ROOT = path.join(process.cwd(), "src/app/api");

/** The `/api/((?!a|b).*)` entry — the canonical list of api middleware exclusions. */
function apiMatcherEntry(matcher: readonly string[]): string {
  const entry = matcher.find((m) => m.startsWith("/api/((?!"));
  if (!entry) throw new Error("no /api/ matcher entry found");
  return entry;
}

/** Alternatives inside that entry's negative lookahead, e.g. `instances/[^/]+/aeon-gate`. */
function apiExclusions(matcher: readonly string[]): string[] {
  const inner = apiMatcherEntry(matcher).match(/^\/api\/\(\(\?!([^)]*)\)/)?.[1];
  if (inner === undefined) throw new Error("could not parse the /api/ lookahead");
  // A nested group would silently truncate the parse above. Fail loudly instead.
  if (inner.includes("(")) throw new Error(`unsupported nested group: ${inner}`);
  return inner.length === 0 ? [] : inner.split("|");
}

/**
 * Split `instances/[^/]+/aeon-gate` into ["instances", "[^/]+", "aeon-gate"].
 * A plain `.split("/")` would shred the `[^/]+` token, which itself contains a
 * slash, so match segments explicitly: either the literal dynamic token, or a
 * run of non-slash characters.
 */
function exclusionSegments(exclusion: string): string[] {
  return exclusion.match(/\[\^\/\]\+|[^/]+/g) ?? [];
}

/**
 * Resolve an exclusion against src/app/api, treating `[^/]+` as "any single
 * dynamic segment". True iff some concrete route.ts exists behind it.
 */
function apiRouteExists(exclusion: string): boolean {
  let dirs = [API_ROUTES_ROOT];

  for (const segment of exclusionSegments(exclusion.replace(/\$$/, ""))) {
    const next: string[] = [];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      if (segment === "[^/]+") {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.isDirectory()) next.push(path.join(dir, entry.name));
        }
      } else {
        const candidate = path.join(dir, segment);
        if (fs.existsSync(candidate)) next.push(candidate);
      }
    }
    dirs = next;
  }

  return dirs.some((dir) => fs.existsSync(path.join(dir, "route.ts")));
}

describe("proxy config", () => {
  it("routes only the exact machine-authenticated enrollment endpoint around Clerk", async () => {
    const { config } = await import("@/proxy");
    for (const url of ["/api/infrastructure/first-boot/enroll", "/api/infrastructure/first-boot/enroll?unexpected=1"]) {
      expect(unstable_doesMiddlewareMatch({config,url})).toBe(false);
    }
    for (const url of ["/api/infrastructure/first-boot/enroll/extra", "/api/infrastructure/first-boot/enroll-other",
      "/api/infrastructure/connections/test/hetzner-cloud/capacity/setup", "/api/hivra/agents", "/dashboard/infrastructure"]) {
      expect(unstable_doesMiddlewareMatch({config,url})).toBe(true);
    }
  });
  it("keeps /api/instances/:id/aeon-gate out of the Clerk proxy matcher", async () => {
    const { config } = await import("@/proxy");

    expect(apiExclusions(config.matcher)).toEqual(["instances/[^/]+/aeon-gate$", "infrastructure/first-boot/enroll$", "infrastructure/server-enrollments/report$", "infrastructure/home-connector/install$", "infrastructure/home-connector/enrol$", "activity/ingest$", "activity/collector/renew$", "agent-link$", "agent-bridge$", "agent-network/brain/mcp$", "agent-network/mesh/presence$", "agent-network/mesh/messages$", "agent-network/mesh/messages/[^/]+/ack$", "agent-network/mesh/artifacts$", "agent-network/mesh/artifacts/[^/]+$", "agent-network/mesh/artifacts/[^/]+/complete$", "agent-network/mesh/peers/remove$", "agent-network/mesh/conversations$", "agent-network/mesh/conversations/sync$", "agent-network/mesh/conversations/[^/]+$", "hivra/bridge/install$", "hivra/bridge/enrol$", "hivra/ingress/wake-report$", "hivra/ingress/wake-request$", "mcp/install$", "mcp/hub$", "oauth/register$", "oauth/token$", "oauth/revoke$"]);
  });

  it("routes only the exact brain MCP capability path around Clerk", async () => {
    const { config } = await import("@/proxy");
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/agent-network/brain/mcp" })).toBe(false);
    for (const url of [
      "/api/agent-network/brain/mcp/extra",
      "/api/agent-network/brain/mcp-other",
      "/api/account/shared-memory",
      "/api/agent-network/brain/join",
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("routes only the exact brain-token mesh presence and message paths around Clerk", async () => {
    const { config } = await import("@/proxy");
    const msgId = "11111111-1111-4111-8111-111111111111";
    for (const url of [
      "/api/agent-network/mesh/presence",
      "/api/agent-network/mesh/messages",
      `/api/agent-network/mesh/messages/${msgId}/ack`,
      "/api/agent-network/mesh/artifacts",
      "/api/agent-network/mesh/artifacts/art_123",
      "/api/agent-network/mesh/artifacts/art_123/complete",
      "/api/agent-network/mesh/peers/remove",
      "/api/agent-network/mesh/conversations",
      "/api/agent-network/mesh/conversations/sync",
      "/api/agent-network/mesh/conversations/antigravity--conv_1",
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
    for (const url of [
      "/api/agent-network/mesh/presence/extra",
      "/api/agent-network/mesh/messages/extra",
      `/api/agent-network/mesh/messages/${msgId}/ack/extra`,
      "/api/agent-network/mesh/artifacts/art_123/complete/extra",
      "/api/agent-network/mesh/peers/remove/extra",
      "/api/agent-network/mesh/conversations/sync/extra",
      "/api/account/shared-memory/mesh",
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  // The exclusion used to end at "aeon-gate" with no `$`, unlike every other
  // one. A lookahead without an end anchor also skips Clerk for any longer path
  // that starts with the same text, so a later route named `aeon-gate-foo`, or
  // anything nested under `aeon-gate/`, would have shipped without a session
  // check and nobody would have noticed.
  it("exempts only the exact aeon-gate path from Clerk, not paths that merely start with it", async () => {
    const { config } = await import("@/proxy");
    const id = "11111111-1111-4111-8111-111111111111";

    expect(unstable_doesMiddlewareMatch({ config, url: `/api/instances/${id}/aeon-gate` })).toBe(false);
    for (const url of [
      `/api/instances/${id}/aeon-gate/extra`,
      `/api/instances/${id}/aeon-gate-foo`,
      `/api/instances/${id}/aeon-gates`,
      `/api/instances/${id}/aeon-gate.json`,
      `/api/instances/${id}`,
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("routes only the exact home connector installer and enrol paths around Clerk", async () => {
    const { config } = await import("@/proxy");
    for (const url of ["/api/infrastructure/home-connector/install", "/api/infrastructure/home-connector/enrol"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
    for (const url of ["/api/infrastructure/home-connector", "/api/infrastructure/home-connector/install/x",
      "/api/infrastructure/home-connector/11111111-1111-4111-8111-111111111111", "/api/infrastructure/home-connector/enrol-other"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("routes only the exact local bridge installer and enrol paths around Clerk", async () => {
    const { config } = await import("@/proxy");
    for (const url of ["/api/hivra/bridge/install", "/api/hivra/bridge/enrol"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
    // The owner route and every sibling or child stay behind Clerk.
    for (const url of ["/api/hivra/bridge", "/api/hivra/bridge/install/x", "/api/hivra/bridge/enrol-other",
      "/api/hivra/bridge/enrol/x", "/api/hivra/bridges/install", "/api/hivra/agents"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("routes only the exact host wake-report and wake-request paths around Clerk", async () => {
    const { config } = await import("@/proxy");
    for (const url of ["/api/hivra/ingress/wake-report", "/api/hivra/ingress/wake-request"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
    // Siblings and children stay behind Clerk.
    for (const url of ["/api/hivra/ingress", "/api/hivra/ingress/wake-report/x", "/api/hivra/ingress/wake-requests",
      "/api/hivra/ingress/wake-report-other", "/api/ops/hivra/ingress/status", "/api/hivra/agents"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("routes only the exact server setup report and script paths around Clerk", async () => {
    const { config } = await import("@/proxy");
    for (const url of ["/api/infrastructure/server-enrollments/report", "/enroll", "/enroll/uninstall",
      "/enroll/script", "/enroll/script.sha256"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
    // The owner routes beside the report, and every sibling or child of the
    // script paths, stay behind Clerk.
    for (const url of ["/api/infrastructure/server-enrollments", "/api/infrastructure/server-enrollments/11111111-1111-4111-8111-111111111111/confirm",
      "/api/infrastructure/server-enrollments/report/extra", "/api/infrastructure/server-enrollments/report-other",
      "/enroll/extra", "/enroll/script/extra", "/enroll/uninstall/x", "/enrollment", "/enroll/script.sha256x",
      "/dashboard/infrastructure"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("serves every excluded setup script path from a real route", () => {
    for (const route of ["enroll", "enroll/uninstall", "enroll/script", "enroll/script.sha256"]) {
      expect(fs.existsSync(path.join(process.cwd(), "src/app", route, "route.ts"))).toBe(true);
    }
  });

  it("lets the scoped collector receiver authenticate OTLP without exempting Activity reads", async () => {
    const { config } = await import("@/proxy");
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/activity/ingest" })).toBe(false);
    for (const url of ["/api/activity", "/api/activity/ingest/extra", "/api/activity/ingest-other", "/dashboard/activity"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("lets the guest reporter renew its scoped capability without exempting sibling collector paths", async () => {
    const { config } = await import("@/proxy");
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/activity/collector/renew" })).toBe(false);
    for (const url of ["/api/activity/collector", "/api/activity/collector/renew/extra", "/api/activity/collector/renew-other", "/api/activity/collector/other"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("lets an agent's CLI use its link key without exempting the owner's link routes", async () => {
    const { config } = await import("@/proxy");
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/agent-link" })).toBe(false);
    for (const url of ["/api/agent-link/extra", "/api/agent-links", "/api/hivra/agent-links", "/api/agent-link-other"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("lets an agent reach the local bridge with its link key without exempting the owner's bridge routes", async () => {
    const { config } = await import("@/proxy");
    expect(unstable_doesMiddlewareMatch({ config, url: "/api/agent-bridge" })).toBe(false);
    for (const url of ["/api/agent-bridge/extra", "/api/hivra/bridge", "/api/agent-bridge-other"]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  // A path with a percent-encoded character runs the proxy even when it ends in
  // a static extension or names an excluded route, so the proxy can redirect it
  // to the plain spelling. Build assets and paths with no encoded character keep
  // the exclusions they had.
  it("runs the proxy for percent-encoded paths, including static documents", async () => {
    const { config } = await import("@/proxy");
    const id = "11111111-1111-4111-8111-111111111111";

    for (const url of [
      "/%70ricing",
      "/docs/litepaper/%69ndex.html",
      "/docs/litepaper/index%2ehtml",
      "/%54OKENOMICS.md",
      "/%72obots.txt",
      "/api/%68ealth",
      `/api/instances/${id}/%61eon-gate`,
      "/enroll%2Fscript",
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
    }
  });

  it("keeps build assets and plain static files out of the proxy", async () => {
    const { config } = await import("@/proxy");

    for (const url of [
      "/_next/static/chunks/%5Bturbopack%5D_runtime.js",
      "/_next/static/chunks/%61bc.js",
      "/docs/litepaper/index.html",
      "/favicon.ico",
      "/pwa-icon-192.png",
    ]) {
      expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
    }
  });

  it("splits exclusions without shredding the dynamic-segment token", () => {
    expect(exclusionSegments("instances/[^/]+/aeon-gate")).toEqual([
      "instances",
      "[^/]+",
      "aeon-gate",
    ]);
  });

  /**
   * The matcher array is an OR. An exclusion present in the `/api/(...)` entry
   * but missing from the broad `/(...)` entry does nothing — the broad entry
   * still matches and the middleware still runs.
   */
  it("declares every api exclusion in BOTH matcher entries", async () => {
    const { config } = await import("@/proxy");

    const broadEntry = config.matcher.find((m) => m.startsWith("/((?!"));
    expect(broadEntry).toBeTruthy();

    for (const exclusion of apiExclusions(config.matcher)) {
      expect(broadEntry).toContain(`api/${exclusion}`);
    }
  });

  /**
   * `api/streaming` sat here naming a route this app has never served — the name
   * was cargo from hermes-webui's `api/streaming.py`, a Python module in a
   * different repo, so every grep for it found "hits". A bypass for a
   * nonexistent route is dead weight at best; if someone later creates that
   * route it silently ships exempt from Clerk.
   */
  it("only excludes api routes that actually exist", async () => {
    const { config } = await import("@/proxy");

    const exclusions = apiExclusions(config.matcher);
    expect(exclusions.length).toBeGreaterThan(0);

    const missing = exclusions.filter((exclusion) => !apiRouteExists(exclusion));
    expect(missing).toEqual([]);
  });

  // send-stream proxied to hermes-webui's removed POST /api/chat/start; responses
  // proxied to the agent's POST /v1/responses on :8642, which the per-instance
  // Caddyfile never exposes (bearer -> dashboard-sidecar:9090 ->
  // official-dashboard:9119 -> 405). Both routes are gone. A lingering bypass
  // would silently exempt a resurrected route from Clerk.
  it("carries no bypass for the retired send-stream, responses, or streaming routes", async () => {
    const { config } = await import("@/proxy");
    const matcherText = config.matcher.join("\n");

    expect(matcherText).not.toContain("send-stream");
    expect(matcherText).not.toContain("responses");
    expect(matcherText).not.toContain("streaming");
  });

  it("no longer exports an SSE bypass list (no SSE route needs one)", async () => {
    const proxyModule = await import("@/proxy");

    expect(proxyModule).not.toHaveProperty("SSE_BYPASS_PATH_PATTERNS");
  });

  it("keeps the exported matcher config statically analyzable for Next.js builds", () => {
    const proxySource = fs.readFileSync(path.join(process.cwd(), "src/proxy.ts"), "utf8");
    const configBlock = proxySource.match(/export const config = \{[\s\S]*?\n\};/);

    expect(configBlock?.[0]).toBeTruthy();
    expect(configBlock?.[0]).not.toContain("${");
    expect(configBlock?.[0]).not.toContain(".join(");
    expect(configBlock?.[0]).not.toContain(".map(");
  });
});
