import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import sensible from "@fastify/sensible";
import { isBlockedNavigationHost } from "../src/navigation-guard.js";
import { mintSignedUrl, verifySignedUrl } from "../src/auth/signed-url.js";
import { NonceStore } from "../src/auth/nonce-store.js";
import { revalidateTierOrExit } from "../src/tier/revalidate.js";
import { parseCookies } from "../src/cookies/parse.js";
import { registerSessionRoutes } from "../src/routes/session.js";
import { registerCookieRoutes } from "../src/routes/cookies.js";
import { registerFlowRoutes } from "../src/routes/flows.js";
import { fakeConfig, fakeSessionManager, silentLogger } from "./_fakes.js";
import type { Config } from "../src/config.js";
import type { Logger } from "../src/logger.js";

describe("browser-sidecar regression guards", () => {
  it("blocks trailing-dot FQDNs, *.localhost, 0.0.0.0/8, IPv6 link-local/zone/metadata/translated variants", () => {
    for (const host of [
      "warden.",
      "localhost.",
      "sub.localhost",
      "sub.localhost.",
      "0.1.2.3",
      "[fe80::1]",
      "[fe80::1%eth0]",
      "[fd00:ec2::254]",
      "[::127.0.0.1]",
      "[::ffff:0:127.0.0.1]",
      "[0:0:0:0:0:0:0:1]",
    ]) {
      expect(isBlockedNavigationHost(host), host).toBe(true);
    }
  });

  it("signed-url consumeNonce uses maxTtlMs so attacker-shortened ttl cannot allow replay", () => {
    const secret = "test-secret-aaaaaaaaaaaaaaaa";
    const store = new NonceStore(silentLogger() as unknown as Logger);
    const url = mintSignedUrl({
      baseUrl: "https://example.com",
      path: "/x",
      scope: "novnc:vex",
      secret,
      ttlMs: 60_000,
    });
    const u = new URL(url);
    const baseQuery = {
      ts: u.searchParams.get("ts") ?? undefined,
      nonce: u.searchParams.get("nonce") ?? undefined,
      sig: u.searchParams.get("sig") ?? undefined,
      scope: u.searchParams.get("scope") ?? undefined,
    };

    const first = verifySignedUrl({
      path: "/x",
      query: { ...baseQuery, ttl: "10" },
      expectedScope: "novnc:vex",
      secret,
      maxTtlMs: 60_000,
      consumeNonce: (k, exp) => store.consume(k, exp),
    });
    expect(first.ok).toBe(true);

    // Even after 20ms (> attacker ttl=10ms), replaying with full ttl must be rejected
    return new Promise<void>((resolve) => {
      setTimeout(() => {
        const replay = verifySignedUrl({
          path: "/x",
          query: { ...baseQuery, ttl: "60000" },
          expectedScope: "novnc:vex",
          secret,
          maxTtlMs: 60_000,
          consumeNonce: (k, exp) => store.consume(k, exp),
        });
        expect(replay.ok).toBe(false);
        expect(replay.reason).toBe("replay_detected");
        resolve();
      }, 25);
    });
  });

  it("revalidateTierOrExit fails closed on 200 response missing tier_ok: true", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ tier: "pro" }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const cfg = fakeConfig({
        TIER_CHECK_URL: "https://dash.example/api/internal/tier-check",
        TIER_CHECK_INSTANCE_ID: "inst-1",
        TIER_CHECK_TOKEN: "tok",
      }) as Config;
      const res = await revalidateTierOrExit(cfg, silentLogger() as unknown as Logger);
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("tier-revoked");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("parseCookies normalizes relative paths and skips malformed __Host- domains", () => {
    const parsed = parseCookies(
      JSON.stringify([
        { name: "__Host-bad", value: "x", domain: "evil.com/path?x=1", path: "/" },
        { name: "sid", value: "abc", domain: "example.com", path: "app" },
      ]),
    );
    expect(parsed.cookies).toHaveLength(1);
    expect(parsed.cookies[0].name).toBe("sid");
    expect(parsed.cookies[0].path).toBe("/app");
  });

  it("routes reject invalid identity and flow_id with 400 (including cookies dryRun)", async () => {
    const app = Fastify({ logger: false });
    await app.register(sensible);
    const sessions = fakeSessionManager("sid-1");
    const config = fakeConfig() as Config;
    const logger = silentLogger() as unknown as Logger;
    registerSessionRoutes(app, { sessions });
    registerCookieRoutes(app, { sessions });
    registerFlowRoutes(app, { sessions, config, logger });
    await app.ready();

    const r1 = await app.inject({ method: "POST", url: "/session/start", payload: { identity: "../evil" } });
    expect(r1.statusCode).toBe(400);

    const r2 = await app.inject({
      method: "POST",
      url: "/cookies/import",
      payload: {
        identity: "../evil",
        file: JSON.stringify([{ name: "a", value: "b", domain: "example.com" }]),
        dryRun: true,
      },
    });
    expect(r2.statusCode).toBe(400);

    const r3 = await app.inject({
      method: "POST",
      url: "/run_named_flow",
      payload: { session_id: "sid-1", flow_id: "../etc/passwd" },
    });
    expect(r3.statusCode).toBe(400);
  });
});

describe("Wave 10 bug hunt regressions", () => {
  it("blocks WHATWG-normalized IPv6 IPv4-compatible, NAT64, 6to4, and expanded AWS IMDSv2 URLs", async () => {
    const { assertNavigationAllowed, isBlockedNavigationHost } = await import("../src/navigation-guard.js");
    for (const url of [
      "http://[::127.0.0.1]/",
      "http://[::169.254.169.254]/latest/meta-data/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[64:ff9b::169.254.169.254]/",
      "http://[0:0:0:0:0:0:127.0.0.1]/",
      "http://[2002:7f00:0001::1]/",
    ]) {
      expect(() => assertNavigationAllowed(url)).toThrow();
    }
    expect(isBlockedNavigationHost("fd00:ec2:0:0:0:0:0:254")).toBe(true);
  });

  it("parks page on blocked response.url() even when serverAddr is RFC1918 and catches closed-route rejections", async () => {
    const { installPageNavigationWatchdog, installNavigationRouteGuard } = await import("../src/navigation-guard.js");
    const listeners: Record<string, ((arg: unknown) => void)[]> = {};
    const gotoCalls: string[] = [];
    const fakePage = {
      goto: async (u: string) => { gotoCalls.push(u); },
      on: (ev: string, fn: (arg: unknown) => void) => {
        (listeners[ev] ??= []).push(fn);
      },
    };
    installPageNavigationWatchdog(fakePage as never);
    for (const fn of listeners.response ?? []) {
      fn({
        url: () => "http://warden:8080/internal",
        request: () => ({ resourceType: () => "fetch", url: () => "http://warden:8080/internal" }),
        serverAddr: async () => ({ ipAddress: "172.18.0.2", port: 8080 }),
      });
    }
    expect(gotoCalls).toContain("about:blank");

    let routeHandler: ((r: unknown) => Promise<void>) | null = null;
    let wsHandler: ((w: unknown) => Promise<void>) | null = null;
    await installNavigationRouteGuard({
      route: async (_pat, h) => { routeHandler = h as never; },
      routeWebSocket: async (_pat, h) => { wsHandler = h as never; },
    });
    await expect(routeHandler!({
      request: () => ({ url: () => "http://127.0.0.1/" }),
      abort: async () => { throw new Error("Target page, context or browser has been closed"); },
      fallback: async () => {},
    })).resolves.toBeUndefined();
    await expect(wsHandler!({
      url: () => "ws://127.0.0.1/",
      close: async () => { throw new Error("Target page, context or browser has been closed"); },
      connectToServer: () => {},
    })).resolves.toBeUndefined();
  });

  it("pruneIdentityScreenshots only removes exact identity screenshots, not prefix siblings", async () => {
    const { mkdtemp, writeFile, readdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { pruneIdentityScreenshots } = await import("../src/routes/capture.js");
    const dir = await mkdtemp(join(tmpdir(), "hivra-shot-w10-"));
    try {
      const sid = "a".repeat(32);
      const nonce = "b".repeat(12);
      const mine = `vex-${sid}-1700000000000-${nonce}.png`;
      const sibling = `vex-staging-${sid}-1700000000000-${nonce}.png`;
      await writeFile(join(dir, mine), "1");
      await writeFile(join(dir, sibling), "2");
      await pruneIdentityScreenshots(dir, "vex");
      const left = await readdir(dir);
      expect(left).toEqual([sibling]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("Wave 20a: revalidateTierOrExit and cdpBrowserProbe set redirect: error and drain bodies", async () => {
    const { cdpBrowserProbe } = await import("../src/routes/health.js");
    const origFetch = globalThis.fetch;
    const seenRedirects: unknown[] = [];
    let cancelCount = 0;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenRedirects.push(init?.redirect);
      return {
        ok: false,
        status: 403,
        body: {
          cancel: async () => {
            cancelCount += 1;
          },
        },
        json: async () => ({}),
      } as unknown as Response;
    }) as typeof fetch;
    try {
      const cfg = fakeConfig({
        TIER_CHECK_URL: "https://dashboard.example/api/tier-check",
        TIER_CHECK_INSTANCE_ID: "inst-w20a",
        TIER_CHECK_TOKEN: "secret-tok",
      }) as Config;
      const res = await revalidateTierOrExit(cfg, silentLogger() as unknown as Logger);
      expect(res.ok).toBe(false);
      const probeOk = await cdpBrowserProbe(9222, 500)();
      expect(probeOk).toBe(false);
      expect(seenRedirects).toEqual(["error", "error"]);
      expect(cancelCount).toBe(2);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
