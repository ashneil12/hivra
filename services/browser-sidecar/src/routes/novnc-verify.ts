import { join } from "node:path";

import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import { verifySignedUrl } from "../auth/signed-url.js";
import { NonceStore } from "../auth/nonce-store.js";
import { NOVNC_TTL_MS } from "../config.js";

// SCRIPTURE_ANCHOR: verify-gate | Psalm 118:20 | Verse: This is the gate of Yahweh; the righteous will enter into it.
// Caddy's forward_auth target. Returns 200 if the signed URL on
// X-Forwarded-Uri (the client's request URI, set by Caddy) is valid, 401
// otherwise. Never 5xx — Caddy treats anything except 2xx as a denial, but we
// still want to keep this clean.
//
// Scope is derived from the URL path: /browser-sidecar/novnc/<identity>/...
// or, if a single shared seed scope is used, from the ?scope= query param.
//
// Replay protection: every successful verify consumes the URL's nonce in a
// NonceStore persisted under PROFILES_DIR (the named volume), so a restart
// does not make in-flight signed URLs replayable. A second verify with the
// same nonce within TTL returns 401 reason="replay_detected".
//
// Audit logging: every verify (success + failure) is logged with the
// requesting client IP, scope, and reason. Operators can grep for replay
// attempts or scope mismatches in the supervisor's stdout.
const DEFAULT_NOVNC_VERIFY_RATE_LIMIT = {
  max: 60,
  timeWindow: "1 minute",
} as const;

function peerRateLimitKey(req: FastifyRequest): string {
  const raw = req.headers["x-forwarded-for"];
  const joined = Array.isArray(raw) ? raw.join(",") : (raw ?? "");
  const entries = joined
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  // Caddy appends the actual TCP peer IP at the end of X-Forwarded-For, so
  // keying on the rightmost entry prevents clients from bypassing the limit
  // with spoofed leftmost header values.
  return entries.length > 0 ? entries[entries.length - 1] : req.ip;
}

export function registerNovncVerifyRoute(
  app: FastifyInstance,
  deps: {
    config: Config;
    logger: Logger;
    rateLimit?: { max?: number; timeWindow?: number | string };
  },
): void {
  const store = new NonceStore(
    deps.logger,
    join(deps.config.PROFILES_DIR, ".sidecar-state"),
  );
  store.startPruner();

  app.register(async (scoped) => {
    await scoped.register(rateLimit, {
      max: deps.rateLimit?.max ?? DEFAULT_NOVNC_VERIFY_RATE_LIMIT.max,
      timeWindow: deps.rateLimit?.timeWindow ?? DEFAULT_NOVNC_VERIFY_RATE_LIMIT.timeWindow,
      keyGenerator: peerRateLimitKey,
      errorResponseBuilder: (req, context) => {
        const peer = peerRateLimitKey(req);
        deps.logger.warn(
          { event: "novnc_verify_rate_limited", peer, max: context.max, after: context.after },
          "noVNC verify rate limited",
        );
        return { statusCode: 429, ok: false, reason: "rate_limited" };
      },
    });

    scoped.get("/internal/verify-novnc-url", async (req, reply) => {
      // X-Forwarded-Uri is what Caddy's forward_auth sets from the real request.
      // The signature is checked against this URI's own path, so a signature
      // minted for one path cannot open another.
      const original = (req.headers["x-forwarded-uri"] as string | undefined) ?? "";
      const peer = req.headers["x-forwarded-for"] || req.ip;

      const denyAndLog = (reason: string) => {
        deps.logger.warn(
          { event: "novnc_verify_denied", reason, peer, original_uri_len: original.length },
          "noVNC verify denied",
        );
        return reply.code(401).send({ ok: false, reason });
      };

      if (!original) return denyAndLog("no_original_uri");

      let url: URL;
      try {
        url = new URL(original, "http://placeholder");
      } catch {
        return denyAndLog("malformed_original_uri");
      }

      const scope = url.searchParams.get("scope");
      if (!scope || !scope.startsWith("novnc:")) return denyAndLog("scope_missing_or_wrong_kind");

      const verified = verifySignedUrl({
        path: url.pathname,
        query: {
          ts: url.searchParams.get("ts") ?? undefined,
          nonce: url.searchParams.get("nonce") ?? undefined,
          sig: url.searchParams.get("sig") ?? undefined,
          scope: url.searchParams.get("scope") ?? undefined,
          ttl: url.searchParams.get("ttl") ?? undefined,
        },
        expectedScope: scope as `novnc:${string}`,
        secret: deps.config.SIGNING_SECRET,
        maxTtlMs: NOVNC_TTL_MS,
        consumeNonce: (key, expiresAt) => store.consume(key, expiresAt),
      });
      if (!verified.ok) return denyAndLog(verified.reason ?? "unknown");

      deps.logger.info(
        { event: "novnc_verify_ok", scope, peer, path: url.pathname },
        "noVNC verify ok",
      );
      return { ok: true };
    });
  });
}
