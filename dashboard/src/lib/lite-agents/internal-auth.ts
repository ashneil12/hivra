import "server-only";

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import { readCanaryLiteQaConfig } from "@/lib/lite-agents/canary-qa";
import { liteWorkerConfig } from "@/lib/lite-agents/client";
import { liteSignatureHeaders } from "@/lib/lite-agents/signing";
import { isLocalAuthMode } from "@/lib/self-host/config";

const CLERK_OWNER_PATTERN = /^user_[A-Za-z0-9_-]{1,120}$/;
const LOCAL_OWNER_ID = "hivra-local-operator";
const AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
const CLOCK_SKEW_SECONDS = 300;

export function noStoreJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

function isValidOwnerId(ownerId: string): boolean {
  if (CLERK_OWNER_PATTERN.test(ownerId)) return true;
  return isLocalAuthMode() && ownerId === LOCAL_OWNER_ID;
}

async function readBoundedUtf8Body(request: Request, maxBodyBytes: number): Promise<string | null> {
  if (!request.body || Number(request.headers.get("content-length") ?? 0) > maxBodyBytes) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return raw + decoder.decode();
      size += next.value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      raw += decoder.decode(next.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

function signatureMatches(
  secret: string,
  callbackPath: string,
  signatureVersion: string,
  ownerId: string,
  timestamp: string,
  signature: string,
  rawBody: string,
  agentId: string | null,
  requireAgentBound: boolean,
): boolean {
  const sigBuf = Buffer.from(signature, "hex");
  if (agentId) {
    const boundExpected = liteSignatureHeaders(
      secret,
      "POST",
      callbackPath,
      ownerId,
      rawBody,
      Number(timestamp) * 1000,
      signatureVersion,
      agentId,
    )["x-hivra-signature"];
    if (timingSafeEqual(sigBuf, Buffer.from(boundExpected, "hex"))) {
      return true;
    }
    if (requireAgentBound) {
      return false;
    }
  }
  const legacyExpected = liteSignatureHeaders(
    secret,
    "POST",
    callbackPath,
    ownerId,
    rawBody,
    Number(timestamp) * 1000,
    signatureVersion,
  )["x-hivra-signature"];
  return timingSafeEqual(sigBuf, Buffer.from(legacyExpected, "hex"));
}

export type VerifiedLiteInternalRequest =
  | {
      ok: true;
      ownerId: string;
      agentId: string | null;
      rawBody: string;
      body: Record<string, unknown>;
    }
  | {
      ok: false;
      response: NextResponse;
    };

export async function verifyLiteInternalRequest(
  request: Request,
  options: {
    callbackPath: string;
    signatureVersion: string;
    maxBodyBytes: number;
    requireAgentId?: boolean;
  },
): Promise<VerifiedLiteInternalRequest> {
  const hidden = () => noStoreJson({ error: "not_found" }, 404);

  const ownerId = request.headers.get("x-hivra-account") ?? "";
  const rawAgentId = request.headers.get("x-hivra-agent")?.trim() ?? "";
  const timestamp = request.headers.get("x-hivra-timestamp") ?? "";
  const signature = (request.headers.get("x-hivra-signature") ?? "").toLowerCase();

  if (
    !isValidOwnerId(ownerId) ||
    !TIMESTAMP_PATTERN.test(timestamp) ||
    !SIGNATURE_PATTERN.test(signature) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > CLOCK_SKEW_SECONDS
  ) {
    return { ok: false, response: hidden() };
  }

  let agentId: string | null = null;
  if (rawAgentId) {
    if (!AGENT_ID_PATTERN.test(rawAgentId)) return { ok: false, response: hidden() };
    agentId = rawAgentId;
  } else if (options.requireAgentId) {
    return { ok: false, response: hidden() };
  }

  const candidateSecrets: string[] = [];
  const workerCfg = liteWorkerConfig();
  if (workerCfg?.secret) candidateSecrets.push(workerCfg.secret);
  if (isCanonicalGitCanaryDeployment()) {
    const qaCfg = await readCanaryLiteQaConfig(ownerId);
    if (qaCfg?.secret && !candidateSecrets.includes(qaCfg.secret)) {
      candidateSecrets.push(qaCfg.secret);
    }
  }
  if (candidateSecrets.length === 0) {
    return { ok: false, response: hidden() };
  }

  // Return 404 on oversized bodies before auth succeeds so unauthenticated callers
  // cannot probe internal route existence via a pre-auth 413 oracle.
  const rawBody = await readBoundedUtf8Body(request, options.maxBodyBytes).catch(() => null);
  if (rawBody === null) {
    return { ok: false, response: hidden() };
  }

  const requireAgentBound =
    request.headers.get("x-hivra-signature-agent-bound") === "1" ||
    process.env.HIVRA_LITE_REQUIRE_AGENT_BOUND_SIGNATURE === "1";
  const authorized = candidateSecrets.some((secret) =>
    signatureMatches(
      secret,
      options.callbackPath,
      options.signatureVersion,
      ownerId,
      timestamp,
      signature,
      rawBody,
      agentId,
      requireAgentBound,
    ),
  );
  if (!authorized) {
    return { ok: false, response: hidden() };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return { ok: false, response: noStoreJson({ error: "invalid_json" }, 400) };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, response: noStoreJson({ error: "invalid_json" }, 400) };
  }

  return {
    ok: true,
    ownerId,
    agentId,
    rawBody,
    body: parsed as Record<string, unknown>,
  };
}
