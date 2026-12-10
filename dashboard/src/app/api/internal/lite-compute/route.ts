export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

import {
  ensureLiteCloudSandbox,
  execLiteCloudComputer,
  execLiteCodingAgent,
  execLiteGvisorSandbox,
  execLiteHomeComputer,
  listLiteComputeTargets,
} from "@/lib/lite-agents/compute-bridge";
import {
  pollLiteDetachedJob,
  startLiteCloudComputer,
  startLiteDetachedJob,
} from "@/lib/lite-agents/compute-jobs";
import {
  captureLiteComputerScreen,
  performLiteDesktopAction,
} from "@/lib/lite-agents/computer-use";
import { noStoreJson, verifyLiteInternalRequest } from "@/lib/lite-agents/internal-auth";
import {
  LITE_COMPUTE_CALLBACK_PATH,
  LITE_COMPUTE_SIGNATURE_VERSION,
} from "@/lib/lite-agents/signing";
import { log } from "@/lib/logger";

const MAX_BODY_BYTES = 32 * 1024;

export async function POST(request: Request) {
  const verified = await verifyLiteInternalRequest(request, {
    callbackPath: LITE_COMPUTE_CALLBACK_PATH,
    signatureVersion: LITE_COMPUTE_SIGNATURE_VERSION,
    maxBodyBytes: MAX_BODY_BYTES,
    requireAgentId: true,
  });
  if (!verified.ok) return verified.response;

  const { ownerId, body } = verified;
  const agentId = verified.agentId!;
  const action = body.action;

  try {
    if (action === "list_targets") {
      return noStoreJson(await listLiteComputeTargets(ownerId), 200);
    }
    if (action === "ensure_sandbox") {
      const agentName = typeof body.agentName === "string" ? body.agentName : undefined;
      const res = await ensureLiteCloudSandbox(ownerId, agentName);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "exec_sandbox") {
      const sandboxId = typeof body.sandboxId === "string" ? body.sandboxId : "";
      const res = await execLiteGvisorSandbox(ownerId, sandboxId, body.argv);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "exec_cloud_computer") {
      const computerId = typeof body.computerId === "string" ? body.computerId : "";
      const res = await execLiteCloudComputer(ownerId, computerId, body.argv);
      return noStoreJson(res, res.ok ? 200 : res.status);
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
        approvalId: body.approvalId,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "exec_coding_agent") {
      const targetId = typeof body.targetId === "string" ? body.targetId : "";
      const res = await execLiteCodingAgent({
        ownerId,
        agentId,
        targetKind: body.targetKind,
        targetId,
        cli: body.cli,
        mode: body.mode,
        prompt: body.prompt,
        workdir: body.workdir,
        ownerApproved: body.ownerApproved,
        approvalId: body.approvalId,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "start_cloud_computer") {
      const computerId = typeof body.computerId === "string" ? body.computerId : undefined;
      const res = await startLiteCloudComputer(ownerId, computerId);
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "start_detached_job") {
      const targetId = typeof body.targetId === "string" ? body.targetId : "";
      const res = await startLiteDetachedJob({
        ownerId,
        targetKind: body.targetKind,
        targetId,
        argv: body.argv,
        workdir: body.workdir,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "poll_detached_job") {
      const targetId = typeof body.targetId === "string" ? body.targetId : "";
      const res = await pollLiteDetachedJob({
        ownerId,
        targetKind: body.targetKind,
        targetId,
        jobId: body.jobId,
        tailLines: body.tailLines,
        cancel: body.cancel,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "computer_see") {
      const targetId = typeof body.targetId === "string" ? body.targetId : "";
      const res = await captureLiteComputerScreen({
        ownerId,
        agentId,
        targetKind: body.targetKind,
        targetId,
        maxWidth: body.maxWidth,
        region: body.region,
        ownerApproved: body.ownerApproved,
        approvalId: body.approvalId,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    if (action === "computer_action") {
      const targetId = typeof body.targetId === "string" ? body.targetId : "";
      const res = await performLiteDesktopAction({
        ownerId,
        agentId,
        targetKind: body.targetKind,
        targetId,
        action: body.desktopAction,
        steps: body.steps,
        imageWidth: body.imageWidth,
        imageHeight: body.imageHeight,
        captureAfter: body.captureAfter,
        waitAfterMs: body.waitAfterMs,
        maxWidth: body.maxWidth,
        ownerApproved: body.ownerApproved,
        approvalId: body.approvalId,
      });
      return noStoreJson(res, res.ok ? 200 : res.status);
    }
    return noStoreJson({ error: "unknown_action" }, 400);
  } catch (err) {
    log.error("Lite compute bridge failed", err, {
      source: "lite-compute-bridge",
      userId: ownerId,
      agentId,
      action: typeof action === "string" ? action : "unknown",
    });
    return noStoreJson({ error: "internal_error" }, 500);
  }
}
