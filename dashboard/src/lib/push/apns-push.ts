/**
 * Direct Apple Push Notification service (APNs) sender — zero external deps.
 *
 * Uses Node's built-in `node:crypto` (ES256 JWT) and `node:http2` (APNs HTTP/2
 * binary protocol) so native SwiftUI iOS builds can receive real push
 * notifications without going through Expo's relay.
 *
 * Environment variables:
 *   APPLE_APNS_KEY_ID       10-char APNs Auth Key ID (.p8)
 *   APPLE_APNS_TEAM_ID      10-char Apple Developer Team ID (e.g. 9SB4XNH8C5)
 *   APPLE_APNS_PRIVATE_KEY  PEM contents of the .p8 key (literal \n supported)
 *   APPLE_BUNDLE_ID         APNs topic (defaults to cloud.hivra.app)
 *
 * Contract:
 *   - NEVER throws. Missing credentials degrade cleanly to `failed` counts and
 *     a warning log so callers (instance reconcile, agent-notify) never break.
 *   - Returns dead storage tokens (HTTP 410 or 400 BadDeviceToken/Unregistered)
 *     so the caller prunes them (`enabled = false`).
 */

import "server-only";

import crypto from "node:crypto";
import http2 from "node:http2";

import { getAppleBundleId } from "@/lib/billing/apple-products";
import { log } from "@/lib/logger";

const LOG_SOURCE = "apns-push";

export type ApnsEnvironment = "production" | "sandbox";

const APNS_HEX_TOKEN_RE = /^[0-9a-fA-F]{64,200}$/;
const APNS_STORED_TOKEN_RE = /^apns:(production|sandbox):([0-9a-f]{64,200})$/;
const APNS_REQUEST_TIMEOUT_MS = 8_000;
const APNS_DEAD_REASONS = new Set(["BadDeviceToken", "Unregistered", "DeviceTokenNotForTopic"]);

export interface ApnsConfig {
  keyId: string;
  teamId: string;
  privateKeyPem: string;
  bundleId: string;
}

export interface ApnsTarget {
  /** Stored row value in `device_tokens.expo_push_token`, used for pruning. */
  storedToken: string;
  /** Raw lowercase hex APNs device token sent in `/3/device/<deviceToken>`. */
  deviceToken: string;
  environment: ApnsEnvironment;
}

export interface ApnsNotificationPayload {
  title: string;
  body?: string;
  url?: string;
  data?: Record<string, unknown>;
}

export interface ApnsSendResult {
  status: number;
  reason?: string;
}

export interface ApnsTransport {
  send(params: {
    host: string;
    deviceToken: string;
    topic: string;
    bearerJwt: string;
    body: string;
  }): Promise<ApnsSendResult>;
}

export interface ApnsFanoutSummary {
  sent: number;
  failed: number;
  deadStoredTokens: string[];
}

export function isApnsDeviceToken(token: unknown): token is string {
  return typeof token === "string" && APNS_HEX_TOKEN_RE.test(token.trim());
}

export function formatStoredApnsToken(
  deviceToken: string,
  environment: ApnsEnvironment
): string {
  return `apns:${environment}:${deviceToken.trim().toLowerCase()}`;
}

export function parseStoredApnsToken(
  storedToken: string,
  fallbackEnvironment?: string | null
): ApnsTarget | null {
  const match = APNS_STORED_TOKEN_RE.exec(storedToken.trim());
  if (match) {
    return {
      storedToken,
      environment: match[1] as ApnsEnvironment,
      deviceToken: match[2],
    };
  }
  if (isApnsDeviceToken(storedToken)) {
    const env: ApnsEnvironment =
      fallbackEnvironment === "sandbox" ? "sandbox" : "production";
    return {
      storedToken,
      environment: env,
      deviceToken: storedToken.trim().toLowerCase(),
    };
  }
  return null;
}

export function apnsHostForEnvironment(environment: ApnsEnvironment): string {
  return environment === "sandbox"
    ? "https://api.sandbox.push.apple.com"
    : "https://api.push.apple.com";
}

export function readApnsConfigFromEnv(): ApnsConfig | null {
  const keyId = process.env.APPLE_APNS_KEY_ID?.trim() || "";
  const teamId = process.env.APPLE_APNS_TEAM_ID?.trim() || "";
  const rawKey = process.env.APPLE_APNS_PRIVATE_KEY?.trim() || "";
  if (!keyId || !teamId || !rawKey) return null;
  const privateKeyPem = rawKey.includes("\\n") ? rawKey.replace(/\\n/g, "\n") : rawKey;
  return {
    keyId,
    teamId,
    privateKeyPem,
    bundleId: getAppleBundleId(),
  };
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

/**
 * Mint an APNs provider JWT (RFC 7519, ES256 / IEEE P1363 signature format).
 */
export function signApnsJwt(
  config: Pick<ApnsConfig, "keyId" | "teamId" | "privateKeyPem">,
  nowSeconds = Math.floor(Date.now() / 1000)
): string {
  const header = base64UrlEncode(
    JSON.stringify({ alg: "ES256", kid: config.keyId })
  );
  const claims = base64UrlEncode(
    JSON.stringify({ iss: config.teamId, iat: nowSeconds })
  );
  const signingInput = `${header}.${claims}`;
  const signature = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: config.privateKeyPem,
    dsaEncoding: "ieee-p1363",
  });
  return `${signingInput}.${base64UrlEncode(signature)}`;
}

export function buildApnsBody(payload: ApnsNotificationPayload): string {
  const alert: Record<string, string> = { title: payload.title };
  if (payload.body) alert.body = payload.body;
  const envelope: Record<string, unknown> = {
    aps: {
      alert,
      sound: "default",
    },
    ...(payload.data ?? {}),
  };
  if (payload.url) {
    envelope.url = payload.url;
  }
  return JSON.stringify(envelope);
}

const defaultHttp2Transport: ApnsTransport = {
  async send({ host, deviceToken, topic, bearerJwt, body }) {
    return await new Promise<ApnsSendResult>((resolve, reject) => {
      const client = http2.connect(host);
      let req: http2.ClientHttp2Stream | null = null;
      let settled = false;
      const finish = (fn: () => void, forceDestroy = false) => {
        if (settled) return;
        settled = true;
        try {
          if (forceDestroy) {
            try { req?.close(http2.constants.NGHTTP2_CANCEL); } catch {}
            try { req?.destroy(); } catch {}
            client.destroy();
          } else {
            client.close();
          }
        } catch {
          // ignore close/destroy errors
        }
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new Error("APNs request timed out")), true);
      }, APNS_REQUEST_TIMEOUT_MS);

      client.on("error", (err) => {
        clearTimeout(timer);
        finish(() => reject(err), true);
      });

      req = client.request({
        ":method": "POST",
        ":path": `/3/device/${deviceToken}`,
        authorization: `bearer ${bearerJwt}`,
        "apns-topic": topic,
        "apns-push-type": "alert",
        "apns-priority": "10",
        "content-type": "application/json",
      });

      let status = 0;
      const chunks: Buffer[] = [];
      req.on("response", (headers) => {
        const rawStatus = headers[":status"];
        status = typeof rawStatus === "number" ? rawStatus : Number(rawStatus ?? 0);
      });
      req.on("data", (chunk: Buffer | string) => {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      });
      req.on("error", (err) => {
        clearTimeout(timer);
        finish(() => reject(err), true);
      });
      req.on("end", () => {
        clearTimeout(timer);
        let reason: string | undefined;
        if (chunks.length > 0) {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              reason?: unknown;
            };
            if (typeof parsed.reason === "string") reason = parsed.reason;
          } catch {
            // ignore non-JSON body
          }
        }
        finish(() => resolve({ status, reason }));
      });

      req.end(body);
    });
  },
};

export function isDeadApnsResult(result: ApnsSendResult): boolean {
  if (result.status === 410) return true;
  if (result.status === 400 && result.reason && APNS_DEAD_REASONS.has(result.reason)) {
    return true;
  }
  return false;
}

/**
 * Send one alert notification to a batch of native APNs targets.
 * Never throws; returns counts and dead tokens for the caller to prune.
 */
export async function sendApnsPushNotifications(
  targets: ApnsTarget[],
  payload: ApnsNotificationPayload,
  opts?: {
    userId?: string;
    config?: ApnsConfig | null;
    transport?: ApnsTransport;
  }
): Promise<ApnsFanoutSummary> {
  if (targets.length === 0) {
    return { sent: 0, failed: 0, deadStoredTokens: [] };
  }

  const config = opts?.config !== undefined ? opts.config : readApnsConfigFromEnv();
  if (!config) {
    log.warn("APNs credentials not configured; skipping native iOS push", {
      source: LOG_SOURCE,
      failureType: "apns_not_configured",
      userId: opts?.userId,
      targetCount: targets.length,
    });
    return { sent: 0, failed: targets.length, deadStoredTokens: [] };
  }

  let bearerJwt: string;
  try {
    bearerJwt = signApnsJwt(config);
  } catch (err) {
    log.warn("APNs JWT signing failed; skipping native iOS push", {
      source: LOG_SOURCE,
      failureType: "apns_jwt_sign_failed",
      userId: opts?.userId,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { sent: 0, failed: targets.length, deadStoredTokens: [] };
  }

  const transport = opts?.transport ?? defaultHttp2Transport;
  const body = buildApnsBody(payload);

  let sent = 0;
  let failed = 0;
  const deadStoredTokens: string[] = [];

  for (const target of targets) {
    try {
      const result = await transport.send({
        host: apnsHostForEnvironment(target.environment),
        deviceToken: target.deviceToken,
        topic: config.bundleId,
        bearerJwt,
        body,
      });
      if (result.status >= 200 && result.status < 300) {
        sent += 1;
      } else {
        failed += 1;
        if (isDeadApnsResult(result)) {
          deadStoredTokens.push(target.storedToken);
        } else {
          log.warn("APNs rejected notification", {
            source: LOG_SOURCE,
            failureType: "apns_send_rejected",
            userId: opts?.userId,
            status: result.status,
            reason: result.reason,
            environment: target.environment,
          });
        }
      }
    } catch (err) {
      failed += 1;
      log.warn("APNs transport error", {
        source: LOG_SOURCE,
        failureType: "apns_transport_failed",
        userId: opts?.userId,
        environment: target.environment,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { sent, failed, deadStoredTokens };
}
