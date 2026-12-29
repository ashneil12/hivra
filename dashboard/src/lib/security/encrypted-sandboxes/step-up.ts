import { createHash, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { isConsoleUnlockedFromRequest } from "@/lib/security/console-lock";
import { canonicalJson } from "./audit-chain";
import {
  STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
  type BreakGlassAuthMode,
  type BreakGlassScope,
} from "./types";

export interface BreakGlassStepUpRequest {
  request: Request;
  userId: string;
  targetId: string;
  scopes: readonly BreakGlassScope[];
  ttlSeconds: number;
  authChannel: "cookie" | "bearer" | "api_key" | "mcp" | "unknown";
  sessionOrigin: "web" | "cli" | "mobile" | "desktop_webview" | "unknown";
  purpose: typeof STEP_UP_PURPOSE_BREAK_GLASS_GRANT;
  ownerPublicKeyPem?: string | null;
  ownerChallenge?: string | null;
  ownerSignatureBase64Url?: string | null;
  nowSeconds?: number;
}

export type BreakGlassStepUpVerificationResult =
  | {
      ok: true;
      authMode: BreakGlassAuthMode;
      stepUpVerificationId: string | null;
      ownerKeySigSha256: string | null;
    }
  | {
      ok: false;
      code: "step_up_required" | "owner_signature_invalid";
      status: 403;
      message: string;
    };

/**
 * Pluggable step-up verifier boundary so open-source standalone builds
 * (`HIVRA_AUTH_MODE=local HIVRA_STANDALONE_BUILD=1`) stay fail-closed with zero
 * dependency on managed auth tables, while managed deployments wire the Better
 * Auth 5-minute single-use `hvsu_` verifier (`purpose: "break_glass_grant"`).
 */
export interface BreakGlassStepUpVerifier {
  verify(input: BreakGlassStepUpRequest): Promise<BreakGlassStepUpVerificationResult>;
}

/**
 * Single-use server-issued challenge consumer for Owner-Key Mode step-up.
 * Implementations MUST atomically verify the challenge was issued for
 * `(userId, targetId)`, has not expired, and mark it consumed so replay fails closed.
 */
export type OwnerChallengeConsumer = (params: {
  userId: string;
  targetId: string;
  challenge: string;
  nowSeconds: number;
}) => Promise<boolean> | boolean;

const OWNER_STEP_UP_DOMAIN = "hivra-owner-break-glass-approval-v1\0";

export function buildOwnerStepUpSignMessage(params: {
  userId: string;
  targetId: string;
  challenge: string;
  scopes: readonly BreakGlassScope[];
  ttlSeconds: number;
}): Buffer {
  const payload = canonicalJson({
    challenge: params.challenge,
    purpose: STEP_UP_PURPOSE_BREAK_GLASS_GRANT,
    scopes: [...params.scopes].sort(),
    targetId: params.targetId,
    ttlSeconds: params.ttlSeconds,
    userId: params.userId,
  });
  return Buffer.from(`${OWNER_STEP_UP_DOMAIN}${payload}`, "utf8");
}

export function verifyOwnerKeyStepUpSignature(params: {
  ownerPublicKeyPem: string;
  userId: string;
  targetId: string;
  scopes: readonly BreakGlassScope[];
  ttlSeconds: number;
  challenge: string;
  signatureBase64Url: string;
}): { ok: true; ownerKeySigSha256: string } | { ok: false; message: string } {
  if (
    !params.userId.trim() ||
    !params.targetId.trim() ||
    params.userId.includes("\0") ||
    params.targetId.includes("\0") ||
    !params.challenge ||
    params.challenge.length < 16 ||
    params.challenge.length > 256 ||
    params.challenge.includes("\0")
  ) {
    return { ok: false, message: "Invalid owner approval challenge or binding." };
  }
  let pubKey;
  try {
    pubKey = createPublicKey(params.ownerPublicKeyPem);
  } catch {
    return { ok: false, message: "Invalid registered owner public key." };
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    return { ok: false, message: "Registered owner key must be Ed25519." };
  }
  const sigBytes = Buffer.from(params.signatureBase64Url, "base64url");
  if (sigBytes.length !== 64 || sigBytes.toString("base64url") !== params.signatureBase64Url) {
    return { ok: false, message: "Malformed owner approval signature." };
  }
  const message = buildOwnerStepUpSignMessage({
    userId: params.userId,
    targetId: params.targetId,
    challenge: params.challenge,
    scopes: params.scopes,
    ttlSeconds: params.ttlSeconds,
  });
  if (!cryptoVerify(null, message, pubKey, sigBytes)) {
    return { ok: false, message: "Owner approval signature verification failed." };
  }
  return {
    ok: true,
    ownerKeySigSha256: createHash("sha256").update(sigBytes).digest("hex"),
  };
}

/**
 * Default fail-closed verifier for standalone open-source Hivra (`HIVRA_AUTH_MODE=local`).
 * - Allows verified Ed25519 owner-key signatures ONLY when backed by a single-use
 *   server-issued challenge consumer (`consumeOwnerChallenge`) and bound to grant
 *   `(userId, targetId, scopes, ttlSeconds)`.
 * - Otherwise requires an interactive web-cookie session with a valid local console
 *   re-auth cookie (`hivra_console_unlock`).
 * - Machine credentials (API keys, bearer/CLI tokens, MCP tokens, non-web origins)
 *   always fail closed with `403 step_up_required` unless single-use owner-key signed.
 */
export function createFailClosedLocalBreakGlassVerifier(options: {
  consoleLockSecret?: string;
  consumeOwnerChallenge?: OwnerChallengeConsumer;
} = {}): BreakGlassStepUpVerifier {
  return {
    async verify(input: BreakGlassStepUpRequest): Promise<BreakGlassStepUpVerificationResult> {
      if (input.purpose !== STEP_UP_PURPOSE_BREAK_GLASS_GRANT) {
        return {
          ok: false,
          code: "step_up_required",
          status: 403,
          message: "Confirm it's you to grant temporary access.",
        };
      }

      if (input.ownerSignatureBase64Url) {
        if (!options.consumeOwnerChallenge) {
          return {
            ok: false,
            code: "owner_signature_invalid",
            status: 403,
            message: "Owner-key challenge verification is not configured.",
          };
        }
        if (!input.ownerPublicKeyPem || !input.ownerChallenge) {
          return {
            ok: false,
            code: "owner_signature_invalid",
            status: 403,
            message: "Owner key verification requires a registered owner public key and challenge.",
          };
        }
        const checked = verifyOwnerKeyStepUpSignature({
          ownerPublicKeyPem: input.ownerPublicKeyPem,
          userId: input.userId,
          targetId: input.targetId,
          scopes: input.scopes,
          ttlSeconds: input.ttlSeconds,
          challenge: input.ownerChallenge,
          signatureBase64Url: input.ownerSignatureBase64Url,
        });
        if (!checked.ok) {
          return {
            ok: false,
            code: "owner_signature_invalid",
            status: 403,
            message: checked.message,
          };
        }
        const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
        const consumed = await options.consumeOwnerChallenge({
          userId: input.userId,
          targetId: input.targetId,
          challenge: input.ownerChallenge,
          nowSeconds: now,
        });
        if (!consumed) {
          return {
            ok: false,
            code: "owner_signature_invalid",
            status: 403,
            message: "Owner approval challenge is unknown, expired, or already used.",
          };
        }
        return {
          ok: true,
          authMode: "owner_key",
          stepUpVerificationId: null,
          ownerKeySigSha256: checked.ownerKeySigSha256,
        };
      }

      if (input.authChannel !== "cookie" || input.sessionOrigin !== "web") {
        return {
          ok: false,
          code: "step_up_required",
          status: 403,
          message:
            "Temporary access grants require interactive browser confirmation. Machine tokens cannot self-mint grants.",
        };
      }

      const unlocked = isConsoleUnlockedFromRequest(input.request, input.userId, {
        secret: options.consoleLockSecret,
        nowSeconds: input.nowSeconds,
      });
      if (!unlocked.unlocked) {
        return {
          ok: false,
          code: "step_up_required",
          status: 403,
          message: "Confirm it's you to grant temporary access.",
        };
      }

      return {
        ok: true,
        authMode: "local_reauth",
        stepUpVerificationId: null,
        ownerKeySigSha256: null,
      };
    },
  };
}
