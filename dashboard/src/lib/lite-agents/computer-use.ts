import "server-only";
import { authorizeHomeBridgeExecution } from "@/lib/lite-agents/compute-bridge";

import { execRefusalCopy, runLinkedCommand } from "@/lib/agent-links/exec";
import { linkTarget } from "@/lib/agent-links/eligibility";
import { loadOwnedRow } from "@/lib/agent-links/store";
import { decryptSecret } from "@/lib/crypto";
import {
  executeGvisorComputerCommand,
  GvisorComputerError,
} from "@/lib/hivra/gvisor-computer-service";
import {
  execViaRelay,
  HostRelayError,
  mintBridgeTicket,
} from "@/lib/infrastructure/host-relay";
import { resolveHostRelayEntitlement } from "@/lib/infrastructure/host-relay-entitlement";
import { isLocalBridgeEnabled } from "@/lib/local-bridge/flag";
import { loadComputer } from "@/lib/local-bridge/store";
import { shellQuoteArg, UUID_PATTERN } from "./compute-bridge";
import {
  buildGuestPythonArgv,
  CUA_LINUX_PROGRAM_PY,
  CUA_PROGRAM_PY,
  DATA_IMAGE_PATTERN,
  GVISOR_MAX_RAW_IMAGE_BYTES,
  MAX_COORD,
  MAX_DATA_URL_CHARS,
  MAX_RAW_IMAGE_BYTES,
  parseCaptureRegion,
  parseCuaGuestJson,
  parseDesktopSteps,
  parseMaxWidth,
  parseTargetKind,
  parseWaitAfterMs,
  type CaptureRegion,
  type ComputerUseTargetKind,
  type DesktopAction,
} from "./computer-use-program";

export type { CaptureRegion, ComputerUseTargetKind, DesktopAction };

export interface CapturedScreenPayload {
  imageDataUrl: string;
  screenWidth: number;
  screenHeight: number;
  imageWidth: number;
  imageHeight: number;
  display: string;
  activeWindow?: string;
  bytes: number;
  frameHash?: string;
  cropOriginX?: number;
  cropOriginY?: number;
  cropWidth?: number;
  cropHeight?: number;
}

export type ScreenCaptureResult =
  | ({
      ok: true;
      kind: ComputerUseTargetKind;
    } & CapturedScreenPayload)
  | { ok: false; status: number; error: string; hint?: string };

export type DesktopActionResult =
  | {
      ok: true;
      kind: ComputerUseTargetKind;
      action: DesktopAction["type"];
      completedSteps: number;
      display: string;
      mappedX?: number;
      mappedY?: number;
      screenshot?: CapturedScreenPayload;
      captureWarning?: string;
    }
  | { ok: false; status: number; error: string; hint?: string };

const HOME_CUA_MAX_OUTPUT_BYTES = 240_000;
const CUA_TIMEOUT_SECONDS = 30;

function parseCapturedScreenPayload(raw: Record<string, unknown>): CapturedScreenPayload | null {
  const imageDataUrl = typeof raw.imageDataUrl === "string" ? raw.imageDataUrl : "";
  if (!imageDataUrl || imageDataUrl.length > MAX_DATA_URL_CHARS || !DATA_IMAGE_PATTERN.test(imageDataUrl)) {
    return null;
  }
  const screenWidth =
    typeof raw.screenWidth === "number" && Number.isFinite(raw.screenWidth) ? Math.max(0, Math.round(raw.screenWidth)) : 0;
  const screenHeight =
    typeof raw.screenHeight === "number" && Number.isFinite(raw.screenHeight) ? Math.max(0, Math.round(raw.screenHeight)) : 0;
  const imageWidth =
    typeof raw.imageWidth === "number" && Number.isFinite(raw.imageWidth) ? Math.max(0, Math.round(raw.imageWidth)) : screenWidth;
  const imageHeight =
    typeof raw.imageHeight === "number" && Number.isFinite(raw.imageHeight) ? Math.max(0, Math.round(raw.imageHeight)) : screenHeight;
  const display = typeof raw.display === "string" && raw.display ? raw.display : "desktop";
  const activeWindow =
    typeof raw.activeWindow === "string" && raw.activeWindow.trim() ? raw.activeWindow.trim().slice(0, 120) : undefined;
  const bytes =
    typeof raw.bytes === "number" && Number.isFinite(raw.bytes)
      ? Math.max(0, Math.round(raw.bytes))
      : Math.round((imageDataUrl.length * 3) / 4);
  const frameHash =
    typeof raw.frameHash === "string" && /^[a-f0-9]{8,64}$/i.test(raw.frameHash) ? raw.frameHash.toLowerCase() : undefined;
  const cropOriginX =
    typeof raw.cropOriginX === "number" && Number.isFinite(raw.cropOriginX) ? Math.max(0, Math.round(raw.cropOriginX)) : undefined;
  const cropOriginY =
    typeof raw.cropOriginY === "number" && Number.isFinite(raw.cropOriginY) ? Math.max(0, Math.round(raw.cropOriginY)) : undefined;
  const cropWidth =
    typeof raw.cropWidth === "number" && Number.isFinite(raw.cropWidth) && raw.cropWidth > 0 ? Math.round(raw.cropWidth) : undefined;
  const cropHeight =
    typeof raw.cropHeight === "number" && Number.isFinite(raw.cropHeight) && raw.cropHeight > 0 ? Math.round(raw.cropHeight) : undefined;
  return {
    imageDataUrl,
    screenWidth,
    screenHeight,
    imageWidth,
    imageHeight,
    display,
    ...(activeWindow ? { activeWindow } : {}),
    bytes,
    ...(frameHash ? { frameHash } : {}),
    ...(cropOriginX !== undefined && cropOriginY !== undefined && cropWidth && cropHeight
      ? { cropOriginX, cropOriginY, cropWidth, cropHeight }
      : {}),
  };
}

async function runGuestPython(input: {
  ownerId: string;
  agentId: string;
  targetKind: ComputerUseTargetKind;
  targetId: string;
  script: string;
  payload: Record<string, unknown>;
  ownerApproved?: unknown;
  approvalId?: unknown;
}): Promise<{ ok: true; stdout: string } | { ok: false; status: number; error: string }> {
  const argv = buildGuestPythonArgv(input.script, input.payload);

  if (input.targetKind === "cloud_computer") {
    if (!UUID_PATTERN.test(input.targetId)) {
      return { ok: false, status: 400, error: "invalid_computer_id" };
    }
    try {
      const row = await loadOwnedRow(input.ownerId, input.targetId);
      if (!row) return { ok: false, status: 404, error: "computer_not_found" };
      if (row.computer_substrate === "gvisor") return { ok: false, status: 400, error: "target_kind_mismatch" };
      const side = linkTarget(row);
      if (!side.ok || side.lane !== "proxmox") return { ok: false, status: 400, error: "unsupported_target" };
      const command = argv.map(shellQuoteArg).join(" ");
      const outcome = await runLinkedCommand(input.ownerId, row, {
        command,
        timeoutSeconds: CUA_TIMEOUT_SECONDS,
      });
      if (outcome.status === "refused") {
        const status =
          outcome.reason === "computer_not_running" || outcome.reason === "computer_asleep"
            ? 409
            : outcome.reason === "not_supported" || outcome.reason === "request_invalid"
              ? 400
              : 503;
        return { ok: false, status, error: execRefusalCopy(outcome.reason) };
      }
      return { ok: true, stdout: outcome.stdout.toString("utf8") };
    } catch {
      return { ok: false, status: 500, error: "cloud_computer_exec_failed" };
    }
  }

  if (input.targetKind === "gvisor_sandbox") {
    if (!UUID_PATTERN.test(input.targetId)) {
      return { ok: false, status: 400, error: "invalid_sandbox_id" };
    }
    try {
      const receipt = (await executeGvisorComputerCommand(input.ownerId, input.targetId, argv)) as Record<string, unknown> | null;
      return { ok: true, stdout: typeof receipt?.stdout === "string" ? receipt.stdout : "" };
    } catch (error) {
      if (error instanceof GvisorComputerError) {
        const status =
          error.code === "not_found"
            ? 404
            : error.code === "plan_required"
              ? 402
              : error.code === "conflict"
                ? 409
                : 503;
        return { ok: false, status, error: error.message };
      }
      return { ok: false, status: 500, error: "sandbox_exec_failed" };
    }
  }

  const authCheck = await authorizeHomeBridgeExecution({
    ownerId: input.ownerId,
    agentId: input.agentId,
    computerId: input.targetId,
    argv,
    cwd: null,
    approvalId: input.approvalId,
  });
  if (!authCheck.ok) {
    return authCheck;
  }
  if (!isLocalBridgeEnabled()) {
    return { ok: false, status: 404, error: "local_bridge_disabled" };
  }
  const relayEntitlement = await resolveHostRelayEntitlement(input.ownerId);
  if (!relayEntitlement.allowed) {
    return { ok: false, status: 403, error: "builder_tier_required" };
  }
  if (!UUID_PATTERN.test(input.targetId) || !UUID_PATTERN.test(input.agentId)) {
    return { ok: false, status: 400, error: "invalid_target_id" };
  }
  const computer = await loadComputer(input.ownerId, input.targetId);
  if (!computer || computer.revoked_at || !computer.bridge_key_encrypted) {
    return { ok: false, status: 404, error: "computer_not_found" };
  }
  try {
    const ticket = mintBridgeTicket(decryptSecret(computer.bridge_key_encrypted), {
      ownerId: input.ownerId,
      agentId: input.agentId,
      computerId: computer.id,
      argv,
      cwd: null,
      timeoutSeconds: CUA_TIMEOUT_SECONDS,
      maxOutputBytes: HOME_CUA_MAX_OUTPUT_BYTES,
    });
    const reply = await execViaRelay(computer.id, ticket, {
      argv,
      timeoutSeconds: CUA_TIMEOUT_SECONDS,
      maxOutputBytes: HOME_CUA_MAX_OUTPUT_BYTES,
    });
    if (!reply.ok) {
      return { ok: false, status: 409, error: reply.message || reply.error || "bridge_refused" };
    }
    return { ok: true, stdout: reply.stdout ?? "" };
  } catch (error) {
    if (error instanceof HostRelayError) {
      return { ok: false, status: error.code === "host_offline" ? 409 : 503, error: error.message };
    }
    return { ok: false, status: 500, error: "home_computer_exec_failed" };
  }
}

export async function captureLiteComputerScreen(input: {
  ownerId: string;
  agentId: string;
  targetKind: unknown;
  targetId: string;
  maxWidth?: unknown;
  region?: unknown;
  ownerApproved?: unknown;
  approvalId?: unknown;
}): Promise<ScreenCaptureResult> {
  const targetKind = parseTargetKind(input.targetKind);
  if (!targetKind) return { ok: false, status: 400, error: "invalid_target_kind" };
  const maxWidth = parseMaxWidth(input.maxWidth);
  const region = input.region === undefined ? null : parseCaptureRegion(input.region);
  if (input.region !== undefined && !region) {
    return { ok: false, status: 400, error: "invalid_capture_region" };
  }

  const maxBytes = targetKind === "gvisor_sandbox" ? GVISOR_MAX_RAW_IMAGE_BYTES : MAX_RAW_IMAGE_BYTES;

  const ran = await runGuestPython({
    ownerId: input.ownerId,
    agentId: input.agentId,
    targetKind,
    targetId: input.targetId,
    script: targetKind === "home_computer" ? CUA_PROGRAM_PY : CUA_LINUX_PROGRAM_PY,
    payload: { mode: "capture", maxWidth, maxBytes, ...(region ? { region } : {}) },
    ownerApproved: input.ownerApproved,
    approvalId: input.approvalId,
  });
  if (!ran.ok) return ran;

  const parsed = parseCuaGuestJson(ran.stdout);
  if (!parsed) return { ok: false, status: 502, error: "invalid_capture_response" };
  if (parsed.ok !== true) {
    const errCode = typeof parsed.error === "string" ? parsed.error : "capture_failed";
    const hint = typeof parsed.hint === "string" ? parsed.hint : undefined;
    const status = errCode === "no_desktop_display" || errCode === "capture_tool_missing" ? 409 : 502;
    return { ok: false, status, error: errCode, ...(hint ? { hint } : {}) };
  }

  const frame = parseCapturedScreenPayload(parsed);
  if (!frame) return { ok: false, status: 502, error: "invalid_capture_image" };

  return {
    ok: true,
    kind: targetKind,
    ...frame,
  };
}

export async function performLiteDesktopAction(input: {
  ownerId: string;
  agentId: string;
  targetKind: unknown;
  targetId: string;
  action?: unknown;
  steps?: unknown;
  imageWidth?: unknown;
  imageHeight?: unknown;
  captureAfter?: unknown;
  waitAfterMs?: unknown;
  maxWidth?: unknown;
  ownerApproved?: unknown;
  approvalId?: unknown;
}): Promise<DesktopActionResult> {
  const targetKind = parseTargetKind(input.targetKind);
  if (!targetKind) return { ok: false, status: 400, error: "invalid_target_kind" };
  const parsedSteps = parseDesktopSteps(input.action, input.steps);
  if (!parsedSteps.ok) return { ok: false, status: 400, error: parsedSteps.error };
  const steps = parsedSteps.steps;
  const lastStep = steps[steps.length - 1];

  const imageWidth =
    typeof input.imageWidth === "number" && Number.isFinite(input.imageWidth) && input.imageWidth > 0 && input.imageWidth <= MAX_COORD
      ? Math.round(input.imageWidth)
      : undefined;
  const imageHeight =
    typeof input.imageHeight === "number" && Number.isFinite(input.imageHeight) && input.imageHeight > 0 && input.imageHeight <= MAX_COORD
      ? Math.round(input.imageHeight)
      : undefined;

  const defaultCaptureAfter = targetKind !== "home_computer";
  const shouldCapture = input.captureAfter === undefined ? defaultCaptureAfter : input.captureAfter === true;
  const waitAfterMs = parseWaitAfterMs(input.waitAfterMs);
  const maxWidth = parseMaxWidth(input.maxWidth);
  const maxBytes = targetKind === "gvisor_sandbox" ? GVISOR_MAX_RAW_IMAGE_BYTES : MAX_RAW_IMAGE_BYTES;

  const ran = await runGuestPython({
    ownerId: input.ownerId,
    agentId: input.agentId,
    targetKind,
    targetId: input.targetId,
    script: targetKind === "home_computer" ? CUA_PROGRAM_PY : CUA_LINUX_PROGRAM_PY,
    payload: {
      mode: "act",
      steps,
      ...(imageWidth ? { imageWidth } : {}),
      ...(imageHeight ? { imageHeight } : {}),
      captureAfter: shouldCapture,
      ...(waitAfterMs !== undefined ? { waitAfterMs } : {}),
      maxWidth,
      maxBytes,
    },
    ownerApproved: input.ownerApproved,
    approvalId: input.approvalId,
  });
  if (!ran.ok) return ran;

  const parsed = parseCuaGuestJson(ran.stdout);
  if (!parsed) return { ok: false, status: 502, error: "invalid_action_response" };
  if (parsed.ok !== true) {
    const errCode = typeof parsed.error === "string" ? parsed.error : "desktop_action_failed";
    const hint = typeof parsed.hint === "string" ? parsed.hint : undefined;
    const status =
      errCode === "no_desktop_display" ||
      errCode === "desktop_input_unavailable" ||
      errCode === "desktop_browser_missing"
        ? 409
        : 502;
    return { ok: false, status, error: errCode, ...(hint ? { hint } : {}) };
  }

  const display = typeof parsed.display === "string" && parsed.display ? parsed.display : "desktop";
  const mappedX = typeof parsed.mappedX === "number" && Number.isFinite(parsed.mappedX) ? Math.round(parsed.mappedX) : undefined;
  const mappedY = typeof parsed.mappedY === "number" && Number.isFinite(parsed.mappedY) ? Math.round(parsed.mappedY) : undefined;
  const completedSteps =
    typeof parsed.completedSteps === "number" && Number.isFinite(parsed.completedSteps) && parsed.completedSteps > 0
      ? Math.round(parsed.completedSteps)
      : steps.length;

  const rawShot =
    parsed.screenshot && typeof parsed.screenshot === "object" && !Array.isArray(parsed.screenshot)
      ? (parsed.screenshot as Record<string, unknown>)
      : null;
  const screenshot = rawShot ? parseCapturedScreenPayload(rawShot) : null;
  const captureWarning =
    typeof parsed.captureWarning === "string" && parsed.captureWarning.trim()
      ? parsed.captureWarning.trim().slice(0, 220)
      : shouldCapture && !screenshot
        ? "invalid_capture_image"
        : undefined;

  return {
    ok: true,
    kind: targetKind,
    action: lastStep.type,
    completedSteps,
    display,
    ...(mappedX !== undefined ? { mappedX } : {}),
    ...(mappedY !== undefined ? { mappedY } : {}),
    ...(screenshot ? { screenshot } : {}),
    ...(captureWarning ? { captureWarning } : {}),
  };
}
