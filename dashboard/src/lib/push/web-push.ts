/**
 * Zero-dependency Web Push sender (RFC 8291 aes128gcm + RFC 8292 VAPID ES256).
 *
 * Works natively in Node 20/22/24 serverless functions using `node:crypto` + `fetch`,
 * delivering real lock-screen push notifications to iOS 16.4+ installed PWAs,
 * Android Chrome/Edge, and Desktop Safari/Chrome/Firefox.
 *
 * Contract:
 *   - NEVER throws from sendWebPushToUser / sendWebPushNotifications.
 *   - Returns `skippedNoTokens: true` immediately without querying Supabase when
 *     VAPID env vars are not configured (keeps tests & unconfigured deploys clean).
 *   - Prunes 404/410 expired subscriptions (`enabled = false`).
 */

import "server-only";

import crypto from "node:crypto";
import { checkOutboundUrlSafety } from "@/lib/url-safety";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";

import { log } from "@/lib/logger";
import { supabaseAdmin } from "@/lib/supabase";

const LOG_SOURCE = "web-push";

export interface WebPushConfig {
  publicKey: string;
  privateKeyObject: crypto.KeyObject;
  subject: string;
}

export interface WebPushSubscriptionTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface WebPushPayload {
  title: string;
  body?: string;
  url?: string;
  tag?: string;
  badgeCount?: number;
  data?: Record<string, unknown>;
}

export interface WebPushTransportResponse {
  status: number;
  body?: string;
}

export type WebPushTransport = (
  endpoint: string,
  init: {
    headers: Record<string, string>;
    body: Buffer;
  },
) => Promise<WebPushTransportResponse>;

export interface WebPushSendSummary {
  attempted: number;
  sent: number;
  failed: number;
  pruned: number;
  expiredEndpoints: string[];
}

export interface WebPushUserSummary {
  attempted: number;
  sent: number;
  failed: number;
  pruned: number;
  skippedNoTokens: boolean;
}

function b64urlDecode(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

function b64urlEncode(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

/**
 * Convert a raw 32-byte P-256 private scalar + 65-byte uncompressed public key
 * into a Node KeyObject via JWK (no ASN.1 hand-assembly required).
 */
export function buildVapidPrivateKeyObject(
  rawPrivateKey: string,
  rawPublicKeyB64Url: string,
): crypto.KeyObject | null {
  const trimmed = rawPrivateKey.trim();
  if (!trimmed) return null;

  if (trimmed.includes("BEGIN")) {
    try {
      return crypto.createPrivateKey(trimmed.replace(/\\n/g, "\n"));
    } catch {
      return null;
    }
  }

  try {
    const dBytes = b64urlDecode(trimmed);
    const pubBytes = b64urlDecode(rawPublicKeyB64Url.trim());
    if (dBytes.length !== 32 || pubBytes.length !== 65 || pubBytes[0] !== 0x04) {
      return null;
    }
    const x = pubBytes.subarray(1, 33).toString("base64url");
    const y = pubBytes.subarray(33, 65).toString("base64url");
    return crypto.createPrivateKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x,
        y,
        d: dBytes.toString("base64url"),
      },
      format: "jwk",
    });
  } catch {
    return null;
  }
}

export function resolveWebPushConfig(
  env: Record<string, string | undefined> = process.env,
): WebPushConfig | null {
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY?.trim() || "";
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY?.trim() || "";
  const subject = env.WEB_PUSH_VAPID_SUBJECT?.trim() || "mailto:support@hivra.cloud";

  if (!publicKey || !privateKey) return null;
  const pubBytes = b64urlDecode(publicKey);
  if (pubBytes.length !== 65 || pubBytes[0] !== 0x04) return null;

  const privateKeyObject = buildVapidPrivateKeyObject(privateKey, publicKey);
  if (!privateKeyObject) return null;

  return { publicKey, privateKeyObject, subject };
}

function isPrivateOrLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower.endsWith(".local") ||
    lower.endsWith(".internal") ||
    lower === "::1" ||
    lower === "0:0:0:0:0:0:0:1"
  ) {
    return true;
  }

  // IPv4 literal check
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(lower);
  if (ipv4Match) {
    const [a, b] = [Number(ipv4Match[1]), Number(ipv4Match[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }

  // IPv6 ULA / link-local
  if (lower.includes(":") && /^(fc|fd|fe80|::ffff:)/i.test(lower)) {
    return true;
  }

  return false;
}

export function isValidWebPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string") return false;
  const trimmed = endpoint.trim();
  if (trimmed.length < 16 || trimmed.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  if (!parsed.hostname || !parsed.hostname.includes(".")) return false;
  if (isPrivateOrLocalHostname(parsed.hostname)) return false;
  if (!checkOutboundUrlSafety(trimmed).ok) return false;
  return true;
}

export function isValidWebPushKeys(keys: { p256dh?: unknown; auth?: unknown }): boolean {
  if (typeof keys.p256dh !== "string" || typeof keys.auth !== "string") return false;
  try {
    const p256dh = b64urlDecode(keys.p256dh);
    const auth = b64urlDecode(keys.auth);
    return p256dh.length === 65 && p256dh[0] === 0x04 && auth.length === 16;
  } catch {
    return false;
  }
}

/**
 * Translate native deep links (`hivra://chat/<id>`, `hivra://approval/<id>`) or
 * relative dashboard paths into a safe same-origin `/dashboard...` web path.
 */
export function mapDeepLinkToWebPath(rawUrl?: string | null): string {
  if (!rawUrl || typeof rawUrl !== "string") return "/dashboard";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "/dashboard";

  if (trimmed.startsWith("/dashboard")) {
    if (trimmed.startsWith("//") || trimmed.includes("\\")) return "/dashboard";
    return trimmed;
  }

  const chatMatch = /^hivra:\/\/(?:chat|approval)\/([a-zA-Z0-9_-]{1,128})$/.exec(trimmed);
  if (chatMatch) {
    return `/dashboard/instances/${chatMatch[1]}`;
  }

  if (trimmed === "hivra://launch") {
    return "/dashboard/launch";
  }

  return "/dashboard";
}

/**
 * RFC 8291 (`aes128gcm`) message encryption for Web Push.
 */
export function encryptWebPushPayload(
  plaintext: string | Buffer,
  userPublicKeyB64Url: string,
  userAuthB64Url: string,
  opts?: {
    salt?: Buffer;
    serverEcdh?: crypto.ECDH;
  },
): Buffer {
  const uaPublic = b64urlDecode(userPublicKeyB64Url);
  const authSecret = b64urlDecode(userAuthB64Url);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscriber p256dh public key");
  }
  if (authSecret.length !== 16) {
    throw new Error("Invalid subscriber auth secret");
  }

  const salt = opts?.salt ?? crypto.randomBytes(16);
  const asEcdh = opts?.serverEcdh ?? crypto.createECDH("prime256v1");
  if (!opts?.serverEcdh) {
    asEcdh.generateKeys();
  }
  const asPublic = asEcdh.getPublicKey();
  const ecdhSecret = asEcdh.computeSecret(uaPublic);

  // IKM = HKDF(salt=auth_secret, ikm=ecdh_secret, info="WebPush: info\0" || ua_public || as_public, L=32)
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0", "utf8"),
    uaPublic,
    asPublic,
  ]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  // CEK = HKDF(salt=salt, ikm=ikm, info="Content-Encoding: aes128gcm\0", L=16)
  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "utf8"), 16),
  );
  // NONCE = HKDF(salt=salt, ikm=ikm, info="Content-Encoding: nonce\0", L=12)
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "utf8"), 12),
  );

  // Record payload = plaintext || 0x02 (final record delimiter per RFC 8188)
  const record = Buffer.concat([
    typeof plaintext === "string" ? Buffer.from(plaintext, "utf8") : plaintext,
    Buffer.from([0x02]),
  ]);

  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const encrypted = Buffer.concat([cipher.update(record), cipher.final()]);
  const authTag = cipher.getAuthTag();

  // RFC 8188 header: salt (16) || rs (4, uint32be=4096) || idlen (1, =65) || keyid (65)
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic]);

  return Buffer.concat([header, encrypted, authTag]);
}

/**
 * RFC 8292 VAPID Authorization header (`vapid t=<JWT>, k=<publicKey>`).
 */
export function buildVapidAuthorizationHeader(
  endpoint: string,
  config: WebPushConfig,
  nowSec: number = Math.floor(Date.now() / 1000),
): string {
  const origin = new URL(endpoint).origin;
  const header = b64urlEncode(JSON.stringify({ typ: "JWT", alg: "ES256" }));
  const claims = b64urlEncode(
    JSON.stringify({
      aud: origin,
      exp: nowSec + 12 * 60 * 60,
      sub: config.subject,
    }),
  );
  const signingInput = `${header}.${claims}`;
  const sig = crypto.sign("sha256", Buffer.from(signingInput, "utf8"), {
    key: config.privateKeyObject,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${signingInput}.${sig.toString("base64url")}`;
  return `vapid t=${jwt}, k=${config.publicKey}`;
}

const MAX_WEB_PUSH_RESPONSE_BYTES = 4096;

async function readBoundedPushText(res: Response): Promise<string> {
  if (!res.body || typeof res.body.getReader !== "function") {
    return (await res.text().catch(() => "")).slice(0, MAX_WEB_PUSH_RESPONSE_BYTES);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_WEB_PUSH_RESPONSE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = MAX_WEB_PUSH_RESPONSE_BYTES - total;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += value.byteLength;
      if (total >= MAX_WEB_PUSH_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    await reader.cancel().catch(() => {});
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function defaultFetchTransport(
  endpoint: string,
  init: { headers: Record<string, string>; body: Buffer },
): Promise<WebPushTransportResponse> {
  if (!isValidWebPushEndpoint(endpoint)) {
    return { status: 400, body: "Invalid push endpoint" };
  }
  const res = await ssrfSafeFetch(endpoint, {
    method: "POST",
    redirect: "error",
    headers: init.headers,
    body: new Uint8Array(init.body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await readBoundedPushText(res);
  return { status: res.status, body: text };
}

export async function sendWebPushNotifications(
  targets: WebPushSubscriptionTarget[],
  payload: WebPushPayload,
  opts?: {
    config?: WebPushConfig | null;
    transport?: WebPushTransport;
  },
): Promise<WebPushSendSummary> {
  const summary: WebPushSendSummary = {
    attempted: targets.length,
    sent: 0,
    failed: 0,
    pruned: 0,
    expiredEndpoints: [],
  };
  if (targets.length === 0) return summary;

  const config = opts?.config !== undefined ? opts.config : resolveWebPushConfig();
  if (!config) {
    summary.failed = targets.length;
    return summary;
  }

  const transport = opts?.transport ?? defaultFetchTransport;
  const bodyJson = JSON.stringify({
    title: payload.title,
    body: payload.body ?? "",
    url: mapDeepLinkToWebPath(payload.url),
    tag: payload.tag ?? "hivra-alert",
    ...(typeof payload.badgeCount === "number" ? { badgeCount: payload.badgeCount } : {}),
    ...(payload.data ? { data: payload.data } : {}),
  });

  await Promise.all(
    targets.map(async (target) => {
      try {
        const encryptedBody = encryptWebPushPayload(bodyJson, target.p256dh, target.auth);
        const authorization = buildVapidAuthorizationHeader(target.endpoint, config);
        const res = await transport(target.endpoint, {
          headers: {
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "Content-Length": String(encryptedBody.length),
            TTL: "86400",
            Urgency: "high",
          },
          body: encryptedBody,
        });
        if (res.status >= 200 && res.status < 300) {
          summary.sent += 1;
        } else if (res.status === 404 || res.status === 410) {
          summary.failed += 1;
          summary.expiredEndpoints.push(target.endpoint);
        } else {
          summary.failed += 1;
          log.warn("web push delivery rejected by push service", {
            source: LOG_SOURCE,
            status: res.status,
            endpointOrigin: new URL(target.endpoint).origin,
          });
        }
      } catch (err) {
        summary.failed += 1;
        log.warn("web push delivery failed", {
          source: LOG_SOURCE,
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  summary.pruned = summary.expiredEndpoints.length;
  return summary;
}

export async function sendWebPushToUser(
  input: {
    userId: string;
    title: string;
    body?: string;
    url?: string;
    tag?: string;
    badgeCount?: number;
    data?: Record<string, unknown>;
  },
  opts?: {
    config?: WebPushConfig | null;
    transport?: WebPushTransport;
  },
): Promise<WebPushUserSummary> {
  try {
    const config = opts?.config !== undefined ? opts.config : resolveWebPushConfig();
    if (!config || !supabaseAdmin) {
      return { attempted: 0, sent: 0, failed: 0, pruned: 0, skippedNoTokens: true };
    }

    const { data: rows, error } = await supabaseAdmin
      .from("web_push_subscriptions")
      .select("endpoint, p256dh, auth")
      .eq("user_id", input.userId)
      .eq("enabled", true);

    if (error) {
      log.warn("web push subscription lookup failed; skipping", {
        source: LOG_SOURCE,
        userId: input.userId,
        errorMessage: error.message,
      });
      return { attempted: 0, sent: 0, failed: 0, pruned: 0, skippedNoTokens: true };
    }

    const targets: WebPushSubscriptionTarget[] = [];
    for (const raw of rows ?? []) {
      const row = raw as { endpoint?: unknown; p256dh?: unknown; auth?: unknown };
      if (
        isValidWebPushEndpoint(row.endpoint) &&
        isValidWebPushKeys({ p256dh: row.p256dh, auth: row.auth })
      ) {
        targets.push({
          endpoint: row.endpoint,
          p256dh: row.p256dh as string,
          auth: row.auth as string,
        });
      }
    }

    if (targets.length === 0) {
      return { attempted: 0, sent: 0, failed: 0, pruned: 0, skippedNoTokens: true };
    }

    const res = await sendWebPushNotifications(
      targets,
      {
        title: input.title,
        body: input.body,
        url: input.url,
        tag: input.tag,
        badgeCount: input.badgeCount,
        data: input.data,
      },
      { config, transport: opts?.transport },
    );

    if (res.expiredEndpoints.length > 0) {
      const { error: pruneErr } = await supabaseAdmin
        .from("web_push_subscriptions")
        .update({ enabled: false })
        .eq("user_id", input.userId)
        .in("endpoint", res.expiredEndpoints);
      if (pruneErr) {
        log.warn("failed to prune expired web push subscriptions", {
          source: LOG_SOURCE,
          userId: input.userId,
          errorMessage: pruneErr.message,
        });
      }
    }

    return {
      attempted: res.attempted,
      sent: res.sent,
      failed: res.failed,
      pruned: res.pruned,
      skippedNoTokens: false,
    };
  } catch (err) {
    log.warn("sendWebPushToUser failed", {
      source: LOG_SOURCE,
      userId: input.userId,
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    return { attempted: 0, sent: 0, failed: 0, pruned: 0, skippedNoTokens: true };
  }
}
