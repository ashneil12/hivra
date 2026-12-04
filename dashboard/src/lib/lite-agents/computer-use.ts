import "server-only";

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
  CUA_ACTION_PY,
  CUA_CAPTURE_PY,
  DATA_IMAGE_PATTERN,
  GVISOR_MAX_RAW_IMAGE_BYTES,
  MAX_COORD,
  MAX_DATA_URL_CHARS,
  MAX_RAW_IMAGE_BYTES,
  parseCuaGuestJson,
  parseDesktopAction,
  parseMaxWidth,
  parseTargetKind,
  type ComputerUseTargetKind,
  type DesktopAction,
} from "./computer-use-program";

export type { ComputerUseTargetKind, DesktopAction };

export type ScreenCaptureResult =
  | {
      ok: true;
      kind: ComputerUseTargetKind;
      imageDataUrl: string;
      screenWidth: number;
      screenHeight: number;
      imageWidth: number;
      imageHeight: number;
      display: string;
      activeWindow?: string;
      bytes: number;
    }
  | { ok: false; status: number; error: string; hint?: string };

export type DesktopActionResult =
  | {
      ok: true;
      kind: ComputerUseTargetKind;
      action: DesktopAction["type"];
      display: string;
      mappedX?: number;
      mappedY?: number;
      screenshot?: {
        imageDataUrl: string;
        screenWidth: number;
        screenHeight: number;
        imageWidth: number;
        imageHeight: number;
        display: string;
        activeWindow?: string;
        bytes: number;
      };
      captureWarning?: string;
    }
  | { ok: false; status: number; error: string; hint?: string };

const HOME_CUA_MAX_OUTPUT_BYTES = 240_000;
const CUA_TIMEOUT_SECONDS = 25;

async function runGuestPython(input: {
  ownerId: string;
  agentId: string;
  targetKind: ComputerUseTargetKind;
  targetId: string;
  script: string;
  payload: Record<string, unknown>;
  ownerApproved?: unknown;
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

  if (input.ownerApproved !== true) {
    return { ok: false, status: 403, error: "owner_approval_required" };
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
  ownerApproved?: unknown;
}): Promise<ScreenCaptureResult> {
  const targetKind = parseTargetKind(input.targetKind);
  if (!targetKind) return { ok: false, status: 400, error: "invalid_target_kind" };
  const maxWidth = parseMaxWidth(input.maxWidth);

  const maxBytes = targetKind === "gvisor_sandbox" ? GVISOR_MAX_RAW_IMAGE_BYTES : MAX_RAW_IMAGE_BYTES;

  const ran = await runGuestPython({
    ownerId: input.ownerId,
    agentId: input.agentId,
    targetKind,
    targetId: input.targetId,
    script: CUA_CAPTURE_PY,
    payload: { maxWidth, maxBytes },
    ownerApproved: input.ownerApproved,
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

  const imageDataUrl = typeof parsed.imageDataUrl === "string" ? parsed.imageDataUrl : "";
  if (!imageDataUrl || imageDataUrl.length > MAX_DATA_URL_CHARS || !DATA_IMAGE_PATTERN.test(imageDataUrl)) {
    return { ok: false, status: 502, error: "invalid_capture_image" };
  }
  const screenWidth = typeof parsed.screenWidth === "number" && Number.isFinite(parsed.screenWidth) ? Math.max(0, Math.round(parsed.screenWidth)) : 0;
  const screenHeight = typeof parsed.screenHeight === "number" && Number.isFinite(parsed.screenHeight) ? Math.max(0, Math.round(parsed.screenHeight)) : 0;
  const imageWidth = typeof parsed.imageWidth === "number" && Number.isFinite(parsed.imageWidth) ? Math.max(0, Math.round(parsed.imageWidth)) : screenWidth;
  const imageHeight = typeof parsed.imageHeight === "number" && Number.isFinite(parsed.imageHeight) ? Math.max(0, Math.round(parsed.imageHeight)) : screenHeight;
  const display = typeof parsed.display === "string" && parsed.display ? parsed.display : "desktop";
  const activeWindow = typeof parsed.activeWindow === "string" && parsed.activeWindow.trim() ? parsed.activeWindow.trim().slice(0, 120) : undefined;
  const bytes = typeof parsed.bytes === "number" && Number.isFinite(parsed.bytes) ? Math.max(0, Math.round(parsed.bytes)) : Math.round((imageDataUrl.length * 3) / 4);

  return {
    ok: true,
    kind: targetKind,
    imageDataUrl,
    screenWidth,
    screenHeight,
    imageWidth,
    imageHeight,
    display,
    ...(activeWindow ? { activeWindow } : {}),
    bytes,
  };
}

export async function performLiteDesktopAction(input: {
  ownerId: string;
  agentId: string;
  targetKind: unknown;
  targetId: string;
  action: unknown;
  imageWidth?: unknown;
  imageHeight?: unknown;
  captureAfter?: unknown;
  maxWidth?: unknown;
  ownerApproved?: unknown;
}): Promise<DesktopActionResult> {
  const targetKind = parseTargetKind(input.targetKind);
  if (!targetKind) return { ok: false, status: 400, error: "invalid_target_kind" };
  const parsedAction = parseDesktopAction(input.action);
  if (!parsedAction.ok) return { ok: false, status: 400, error: parsedAction.error };

  const imageWidth =
    typeof input.imageWidth === "number" && Number.isFinite(input.imageWidth) && input.imageWidth > 0 && input.imageWidth <= MAX_COORD
      ? Math.round(input.imageWidth)
      : undefined;
  const imageHeight =
    typeof input.imageHeight === "number" && Number.isFinite(input.imageHeight) && input.imageHeight > 0 && input.imageHeight <= MAX_COORD
      ? Math.round(input.imageHeight)
      : undefined;

  const ran = await runGuestPython({
    ownerId: input.ownerId,
    agentId: input.agentId,
    targetKind,
    targetId: input.targetId,
    script: CUA_ACTION_PY,
    payload: {
      action: parsedAction.action,
      ...(imageWidth ? { imageWidth } : {}),
      ...(imageHeight ? { imageHeight } : {}),
    },
    ownerApproved: input.ownerApproved,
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

  const defaultCaptureAfter = targetKind !== "home_computer";
  const shouldCapture = input.captureAfter === undefined ? defaultCaptureAfter : input.captureAfter === true;
  if (!shouldCapture) {
    return {
      ok: true,
      kind: targetKind,
      action: parsedAction.action.type,
      display,
      ...(mappedX !== undefined ? { mappedX } : {}),
      ...(mappedY !== undefined ? { mappedY } : {}),
    };
  }

  const captured = await captureLiteComputerScreen({
    ownerId: input.ownerId,
    agentId: input.agentId,
    targetKind,
    targetId: input.targetId,
    maxWidth: input.maxWidth,
    ownerApproved: input.ownerApproved,
  });
  if (!captured.ok) {
    return {
      ok: true,
      kind: targetKind,
      action: parsedAction.action.type,
      display,
      ...(mappedX !== undefined ? { mappedX } : {}),
      ...(mappedY !== undefined ? { mappedY } : {}),
      captureWarning: captured.hint || captured.error,
    };
  }

  return {
    ok: true,
    kind: targetKind,
    action: parsedAction.action.type,
    display,
    ...(mappedX !== undefined ? { mappedX } : {}),
    ...(mappedY !== undefined ? { mappedY } : {}),
    screenshot: {
      imageDataUrl: captured.imageDataUrl,
      screenWidth: captured.screenWidth,
      screenHeight: captured.screenHeight,
      imageWidth: captured.imageWidth,
      imageHeight: captured.imageHeight,
      display: captured.display,
      ...(captured.activeWindow ? { activeWindow: captured.activeWindow } : {}),
      bytes: captured.bytes,
    },
  };
}
