// Public stateless HTTP & webhook echo endpoint for AI agents and developers.
//
// Keyless, zero-CAPTCHA, zero-DB: accepts GET, POST, PUT, PATCH, and DELETE
// and returns sanitized request metadata, raw body SHA-256, parsed JSON (when
// valid), and optional timing-safe HMAC-SHA256 verification.
//
// Security boundaries:
// - Per-IP fixed-window rate limit (30 req / 60s).
// - Hard 32 KiB body cap (413 if exceeded).
// - Sensitive auth/cookie/secret headers and internal proxy headers are
//   stripped before echoing so session cookies or infra headers are never
//   reflected.

import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";

import { enforceRateLimit, getIP } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BODY_BYTES = 32 * 1024;
const RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const;

const REDACTED_EXACT = new Set([
  "cookie",
  "set-cookie",
  "authorization",
  "proxy-authorization",
  "x-test-secret",
  "x-real-ip",
  "x-api-key",
]);

const REDACTED_PREFIXES = [
  "x-clerk-",
  "x-vercel-",
  "x-forwarded-",
  "cf-",
  "x-amzn-",
];

function isRedactedHeader(name: string): boolean {
  const lower = name.toLowerCase();
  if (REDACTED_EXACT.has(lower)) return true;
  return REDACTED_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function responseHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Robots-Tag": "noindex, nofollow",
    ...extra,
  };
}

function verifyHmacSha256(bodyBuf: Buffer, signatureHeader: string, secret: string): boolean {
  const cleanSig = signatureHeader.trim().replace(/^sha256=/i, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanSig)) return false;
  const expected = crypto.createHmac("sha256", secret).update(bodyBuf).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(cleanSig, "hex"), Buffer.from(expected, "hex"));
}

async function handleEcho(request: NextRequest) {
  const ip = getIP(request);
  const limit = enforceRateLimit(`public-echo:${ip}`, RATE_LIMIT);
  if (!limit.success) {
    const retryAfter = Math.max(1, Math.ceil(limit.retryAfterMs / 1000));
    return NextResponse.json(
      { ok: false, error: "Rate limit exceeded. Wait before retrying.", retryAfterSeconds: retryAfter },
      { status: 429, headers: responseHeaders({ "Retry-After": String(retryAfter) }) },
    );
  }

  const contentLengthHeader = request.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      return NextResponse.json(
        { ok: false, error: `Body exceeds ${MAX_BODY_BYTES} byte limit.` },
        { status: 413, headers: responseHeaders() },
      );
    }
  }

  const method = request.method.toUpperCase();
  let bodyBuf = Buffer.alloc(0);
  if (method !== "GET" && method !== "HEAD") {
    if (request.body && typeof request.body.getReader === "function") {
      const reader = request.body.getReader();
      const chunks: Uint8Array[] = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > MAX_BODY_BYTES) {
            await reader.cancel().catch(() => {});
            return NextResponse.json(
              { ok: false, error: `Body exceeds ${MAX_BODY_BYTES} byte limit.` },
              { status: 413, headers: responseHeaders() },
            );
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      bodyBuf = Buffer.concat(chunks);
    } else {
      const arrayBuf = await request.arrayBuffer();
      if (arrayBuf.byteLength > MAX_BODY_BYTES) {
        return NextResponse.json(
          { ok: false, error: `Body exceeds ${MAX_BODY_BYTES} byte limit.` },
          { status: 413, headers: responseHeaders() },
        );
      }
      bodyBuf = Buffer.from(arrayBuf);
    }
  }

  const sanitizedHeaders: Record<string, string> = {};
  const redactedKeys: string[] = [];
  request.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (isRedactedHeader(lower)) {
      redactedKeys.push(lower);
    } else {
      sanitizedHeaders[lower] = value;
    }
  });

  const query: Record<string, string> = {};
  request.nextUrl.searchParams.forEach((value, key) => {
    query[key] = value;
  });

  const bodyText = bodyBuf.toString("utf8");
  let parsedJson: unknown = null;
  if (bodyBuf.byteLength > 0) {
    try {
      parsedJson = JSON.parse(bodyText);
    } catch {
      parsedJson = null;
    }
  }

  const sha256 = crypto.createHash("sha256").update(bodyBuf).digest("hex");
  const sigHeader = request.headers.get("x-hub-signature-256");
  const testSecret = request.headers.get("x-test-secret");
  const hmac =
    sigHeader && testSecret
      ? { provided: true, valid: verifyHmacSha256(bodyBuf, sigHeader, testSecret) }
      : { provided: false, valid: null };

  return NextResponse.json(
    {
      ok: true,
      receivedAt: new Date().toISOString(),
      method,
      pathname: request.nextUrl.pathname,
      query,
      contentType: request.headers.get("content-type"),
      headers: sanitizedHeaders,
      redactedHeadersCount: redactedKeys.length,
      bodyBytes: bodyBuf.byteLength,
      sha256,
      json: parsedJson,
      bodyText: parsedJson === null ? bodyText : null,
      hmac,
    },
    { status: 200, headers: responseHeaders() },
  );
}

export const GET = handleEcho;
export const POST = handleEcho;
export const PUT = handleEcho;
export const PATCH = handleEcho;
export const DELETE = handleEcho;
