export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";

import { isCanonicalGitCanaryDeployment } from "@/lib/hivra/canonical-git-canary";
import { readCanaryLiteQaConfig } from "@/lib/lite-agents/canary-qa";
import { liteWorkerConfig } from "@/lib/lite-agents/client";
import {
  execLiteCloudComputer,
  execLiteGvisorSandbox,
  execLiteHomeComputer,
  listLiteComputeTargets,
} from "@/lib/lite-agents/compute-bridge";
import {
  LITE_COMPUTE_CALLBACK_PATH,
  LITE_COMPUTE_SIGNATURE_VERSION,
  liteSignatureHeaders,
} from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";

const MAX_BODY_BYTES = 32 * 1024;
const OWNER_ID_PATTERN = /^user_[A-Za-z0-9]{1,120}$/;
const AGENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TIMESTAMP_PATTERN = /^\d{1,12}$/;
const SIGNATURE_PATTERN = /^[0-9a-f]{64}$/;
const CLOCK_SKEW_SECONDS = 300;

function respond(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } });
}

async function readBody(request: Request): Promise<string | null> {
  if (!request.body || Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;
  const reader = request.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let raw = "";
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) return raw + decoder.decode();
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) {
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
  ownerId: string,
  timestamp: string,
  signature: string,
  rawBody: string,
): boolean {
  const expected = liteSignatureHeaders(
    secret,
    "POST",
    LITE_COMPUTE_CALLBACK_PATH,
    ownerId,
    rawBody,
    Number(timestamp) * 1000,
    LITE_COMPUTE_SIGNATURE_VERSION,
  )["x-hivra-signature"];
  return timingSafeEqual(Buffer.from(signature, "hex"), Buffer.from(expected, "hex"));
}

export async function POST(request: Request) {
  const hidden = () => respond({ error: "not_found" }, 404);
  const ownerId = request.headers.get("x-hivra-account") ?? "";
  const agentId = request.headers.get("x-hivra-agent") ?? "";
  const timestamp = request.headers.get("x-hivra-timestamp") ?? "";
  const signature = request.headers.get("x-hivra-signature") ?? "";

  if (
    !OWNER_ID_PATTERN.test(ownerId) ||
    !AGENT_ID_PATTERN.test(agentId) ||
    !TIMESTAMP_PATTERN.test(timestamp) ||
    !SIGNATURE_PATTERN.test(signature) ||
    Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > CLOCK_SKEW_SECONDS
  ) {
    return hidden();
  }

  const rawBody = await readBody(request).catch(() => null);
  if (rawBody === null) return respond({ error: "body_too_large" }, 413);

  const candidateSecrets: string[] = [];
  const workerCfg = liteWorkerConfig();
  if (workerCfg?.secret) candidateSecrets.push(workerCfg.secret);
  if (isCanonicalGitCanaryDeployment()) {
    const qaCfg = await readCanaryLiteQaConfig(ownerId);
    if (qaCfg?.secret && !candidateSecrets.includes(qaCfg.secret)) {
      candidateSecrets.push(qaCfg.secret);
    }
  }

  const authorized = candidateSecrets.some((secret) =>
    signatureMatches(secret, ownerId, timestamp, signature, rawBody),
  );
  if (!authorized) return hidden();

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return respond({ error: "invalid_json" }, 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return respond({ error: "invalid_request" }, 400);
  }

  const body = parsed as Record<string, unknown>;
  const action = body.action;

  try {
    if (action === "list_targets") {
      return respond(await listLiteComputeTargets(ownerId), 200);
    }
    if (action === "exec_sandbox") {
      const sandboxId = typeof body.sandboxId === "string" ? body.sandboxId : "";
      const res = await execLiteGvisorSandbox(ownerId, sandboxId, body.argv);
      return respond(res, res.ok ? 200 : res.status);
    }
    if (action === "exec_cloud_computer") {
      const computerId = typeof body.computerId === "string" ? body.computerId : "";
      const res = await execLiteCloudComputer(ownerId, computerId, body.argv);
      return respond(res, res.ok ? 200 : res.status);
    }
    if (action === "exec_home") {
      const computerId = typeof body.computerId === "string" ? body.computerId : "";
      const res = await execLiteHomeComputer({
        ownerId,
        agentId,
        computerId,
        argv: body.argv,
        cwd: body.cwd,
        ownerApproved: body.ownerApproved,
      });
      return respond(res, res.ok ? 200 : res.status);
    }
    return respond({ error: "unknown_action" }, 400);
  } catch (err) {
    log.error("Lite compute bridge failed", err, {
      source: "lite-compute-bridge",
      userId: ownerId,
      agentId,
      action: typeof action === "string" ? action : "unknown",
    });
    return respond({ error: "internal_error" }, 500);
  }
}
