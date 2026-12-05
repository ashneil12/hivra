import "server-only";

import { createHmac, timingSafeEqual } from "node:crypto";
import { readCookieValue } from "@/lib/self-host/session-token";

export const CONSOLE_LOCK_COOKIE = "hivra_console_unlock";
export const CONSOLE_LOCK_TTL_SECONDS = 15 * 60;

interface ConsoleUnlockPayload {
  sub: string;
  exp: number;
  iat: number;
}

function getSigningSecret(override?: string): string {
  const secret = (override || process.env.HIVRA_LOCAL_JWT_SECRET || process.env.API_SERVER_KEY || "").trim();
  if (secret.length < 16) {
    throw new Error("Console lock signing secret is not configured.");
  }
  return secret;
}

function signPayload(encoded: string, secret: string): string {
  return createHmac("sha256", secret).update(encoded, "utf8").digest("base64url");
}

export function createConsoleUnlockToken(params: {
  userId: string;
  secret?: string;
  nowSeconds?: number;
  ttlSeconds?: number;
}): string {
  const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const payload: ConsoleUnlockPayload = {
    sub: params.userId,
    iat: now,
    exp: now + (params.ttlSeconds ?? CONSOLE_LOCK_TTL_SECONDS),
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded, getSigningSecret(params.secret));
  return `${encoded}.${sig}`;
}

export function verifyConsoleUnlockToken(params: {
  token: string | null | undefined;
  expectedUserId: string;
  secret?: string;
  nowSeconds?: number;
}): { unlocked: boolean; unlockedUntil: number | null } {
  const raw = params.token?.trim();
  if (!raw) return { unlocked: false, unlockedUntil: null };
  const parts = raw.split(".");
  if (parts.length !== 2) return { unlocked: false, unlockedUntil: null };
  try {
    const [encoded, sig] = parts;
    const expectedSig = signPayload(encoded, getSigningSecret(params.secret));
    const actualBuf = Buffer.from(sig, "utf8");
    const expectedBuf = Buffer.from(expectedSig, "utf8");
    if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
      return { unlocked: false, unlockedUntil: null };
    }
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<ConsoleUnlockPayload>;
    const now = params.nowSeconds ?? Math.floor(Date.now() / 1000);
    if (
      parsed.sub !== params.expectedUserId ||
      typeof parsed.exp !== "number" ||
      typeof parsed.iat !== "number" ||
      parsed.iat > now + 60 ||
      parsed.exp <= now
    ) {
      return { unlocked: false, unlockedUntil: null };
    }
    return { unlocked: true, unlockedUntil: parsed.exp };
  } catch {
    return { unlocked: false, unlockedUntil: null };
  }
}

export function isConsoleUnlockedFromRequest(
  request: Request,
  expectedUserId: string,
  options: { secret?: string; nowSeconds?: number } = {},
): { unlocked: boolean; unlockedUntil: number | null } {
  const token = readCookieValue(request.headers.get("cookie"), CONSOLE_LOCK_COOKIE);
  return verifyConsoleUnlockToken({
    token,
    expectedUserId,
    secret: options.secret,
    nowSeconds: options.nowSeconds,
  });
}
