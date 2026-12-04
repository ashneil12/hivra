import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildBearerAuthPreHandler } from "../src/auth/bearer.js";
import { mintSignedUrl } from "../src/auth/signed-url.js";
import { registerNovncVerifyRoute } from "../src/routes/novnc-verify.js";
import { fakeConfig, silentLogger } from "./_fakes.js";

// Caddy's forward_auth sends the original request to this route and sets
// X-Forwarded-Uri (and X-Forwarded-Method) to the client's request URI. The
// client cannot choose those values, so the verifier must read them. Its
// X-Original-URI header is nothing Caddy sets, and a client can send it freely.
// The shared test signing key from _fakes, so no secret-shaped literal lives here.
const SECRET = (fakeConfig() as { SIGNING_SECRET: string }).SIGNING_SECRET;
const PAGE_PATH = "/browser-sidecar/novnc/vnc.html";
const WEBSOCKET_PATH = "/browser-sidecar/novnc/websockify";

let profilesDir: string;
let app: FastifyInstance;

beforeAll(async () => {
  profilesDir = mkdtempSync(join(tmpdir(), "novnc-verify-"));
  app = Fastify({ logger: false });
  registerNovncVerifyRoute(app, {
    config: fakeConfig({ PROFILES_DIR: profilesDir, SIGNING_SECRET: SECRET }) as never,
    logger: silentLogger() as never,
  });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  rmSync(profilesDir, { recursive: true, force: true });
});

// The request URI a signed URL would arrive with: path plus query.
function signedRequestUri(path: string): string {
  const minted = mintSignedUrl({
    baseUrl: "http://127.0.0.1:8789",
    path,
    scope: "novnc:vex",
    secret: SECRET,
    ttlMs: 600_000,
  });
  const url = new URL(minted);
  return `${url.pathname}${url.search}`;
}

describe("noVNC verify route (forward_auth target)", () => {
  it("accepts a signed page URI carried in X-Forwarded-Uri, which Caddy sets", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/verify-novnc-url",
      headers: { "x-forwarded-uri": signedRequestUri(PAGE_PATH) },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("ignores a client-supplied X-Original-URI, so it cannot authorise another path", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/verify-novnc-url",
      headers: { "x-original-uri": signedRequestUri(PAGE_PATH) },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, reason: "no_original_uri" });
  });

  it("binds the signature to the requested path: a page signature does not open the websocket", async () => {
    const pageUri = signedRequestUri(PAGE_PATH);
    const forwarded = pageUri.replace(PAGE_PATH, WEBSOCKET_PATH);
    const res = await app.inject({
      method: "GET",
      url: "/internal/verify-novnc-url",
      headers: { "x-forwarded-uri": forwarded },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("denies a websocket request that carries no signed query", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/verify-novnc-url",
      headers: { "x-forwarded-uri": WEBSOCKET_PATH },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, reason: "scope_missing_or_wrong_kind" });
  });

  it("denies a malformed X-Forwarded-Uri with 401 instead of 500", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/internal/verify-novnc-url",
      headers: { "x-forwarded-uri": "http://[invalid" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ ok: false, reason: "malformed_original_uri" });
  });

  it("rate-limits repeated requests per rightmost X-Forwarded-For peer", async () => {
    const limitedDir = mkdtempSync(join(tmpdir(), "novnc-verify-rl-"));
    const limitedApp = Fastify({ logger: false });
    registerNovncVerifyRoute(limitedApp, {
      config: fakeConfig({ PROFILES_DIR: limitedDir, SIGNING_SECRET: SECRET }) as never,
      logger: silentLogger() as never,
      rateLimit: { max: 2, timeWindow: "1 minute" },
    });
    await limitedApp.ready();
    try {
      const r1 = await limitedApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": WEBSOCKET_PATH, "x-forwarded-for": "192.0.2.1, 203.0.113.10" },
      });
      expect(r1.statusCode).toBe(401);

      const r2 = await limitedApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": WEBSOCKET_PATH, "x-forwarded-for": "192.0.2.2, 203.0.113.10" },
      });
      expect(r2.statusCode).toBe(401);

      const r3 = await limitedApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": WEBSOCKET_PATH, "x-forwarded-for": "192.0.2.3, 203.0.113.10" },
      });
      expect(r3.statusCode).toBe(429);
      expect(r3.json()).toMatchObject({ ok: false, reason: "rate_limited" });

      const otherPeer = await limitedApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": signedRequestUri(PAGE_PATH), "x-forwarded-for": "203.0.113.20" },
      });
      expect(otherPeer.statusCode).toBe(200);
      expect(otherPeer.json()).toEqual({ ok: true });
    } finally {
      await limitedApp.close();
      rmSync(limitedDir, { recursive: true, force: true });
    }
  });

  it("keeps bearer-auth exemption while enforcing rate limits when mounted under strict bearer auth", async () => {
    const authDir = mkdtempSync(join(tmpdir(), "novnc-verify-auth-"));
    const authApp = Fastify({ logger: false });
    const cfg = fakeConfig({
      PROFILES_DIR: authDir,
      SIGNING_SECRET: SECRET,
      SIDECAR_AUTH_TOKEN: "t".repeat(32),
    }) as never;
    const logger = silentLogger() as never;
    authApp.addHook("onRequest", buildBearerAuthPreHandler(cfg, logger));
    registerNovncVerifyRoute(authApp, {
      config: cfg,
      logger,
      rateLimit: { max: 1, timeWindow: "1 minute" },
    });
    await authApp.ready();
    try {
      const okRes = await authApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": signedRequestUri(PAGE_PATH), "x-forwarded-for": "203.0.113.30" },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.json()).toEqual({ ok: true });

      const limitedRes = await authApp.inject({
        method: "GET",
        url: "/internal/verify-novnc-url",
        headers: { "x-forwarded-uri": signedRequestUri(PAGE_PATH), "x-forwarded-for": "203.0.113.30" },
      });
      expect(limitedRes.statusCode).toBe(429);
      expect(limitedRes.json()).toMatchObject({ ok: false, reason: "rate_limited" });
    } finally {
      await authApp.close();
      rmSync(authDir, { recursive: true, force: true });
    }
  });
});
