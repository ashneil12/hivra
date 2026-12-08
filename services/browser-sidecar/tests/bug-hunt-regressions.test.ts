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
    const secret = "test-secret-1234567890-abcdef";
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
