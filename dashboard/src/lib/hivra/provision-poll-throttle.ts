import {
  formatProvisionStageLabel,
  isProvisionStage,
  type ProvisionStage,
} from "@/lib/hivra/provision-callback";

// When signed host callbacks (`POST /api/hivra/internal/provision-callback`)
// are actively updating `operation_payload.stage_updated_at` with a
// non-terminal stage, skip redundant 2-second Proxmox SSH log greps while the
// callback is fresh and cap fallback SSH probes to one per 10s. Terminal
// callbacks (`ready`/`failed`) always bypass throttling for instant convergence.
const CALLBACK_FRESH_SSH_SKIP_MS = 12_000;
const CALLBACK_STARTING_TUNNEL_SSH_SKIP_MS = 4_000;
const CALLBACK_FALLBACK_SSH_COOLDOWN_MS = 10_000;
const CALLBACK_FUTURE_SKEW_TOLERANCE_MS = 5_000;
const MAX_TRACKED_FALLBACK_POLL_KEYS = 500;

type CallbackFallbackPollRecord = {
  atMs: number;
  stage: ProvisionStage;
  stageUpdatedAtMs: number;
};

const lastCallbackFallbackPoll = new Map<string, CallbackFallbackPollRecord>();

export function resetProxmoxProvisionPollThrottleForTests(): void {
  lastCallbackFallbackPoll.clear();
}

export function clearProxmoxProvisionPollThrottle(pollKey: string): void {
  lastCallbackFallbackPoll.delete(pollKey);
}

function recordCallbackFallbackPoll(
  pollKey: string,
  record: CallbackFallbackPollRecord,
): void {
  if (lastCallbackFallbackPoll.has(pollKey)) {
    lastCallbackFallbackPoll.delete(pollKey);
  } else if (lastCallbackFallbackPoll.size >= MAX_TRACKED_FALLBACK_POLL_KEYS) {
    const oldestKey = lastCallbackFallbackPoll.keys().next().value;
    if (oldestKey !== undefined) lastCallbackFallbackPoll.delete(oldestKey);
  }
  lastCallbackFallbackPoll.set(pollKey, record);
}

function isNonTerminalProvisionStage(
  stage: ProvisionStage | null,
): stage is Exclude<ProvisionStage, "ready" | "failed"> {
  return stage !== null && stage !== "ready" && stage !== "failed";
}

export function extractPayloadProvisionStage(
  payload: Record<string, unknown> | null,
): ProvisionStage | null {
  return typeof payload?.stage === "string" && isProvisionStage(payload.stage)
    ? payload.stage
    : null;
}

export function evaluateCallbackBackedPollThrottle(input: {
  convergenceOperationKind: "provision" | "start" | "restart" | "resize";
  pollKey: string;
  payload: Record<string, unknown> | null;
  nowMs?: number;
}): { throttle: true; stage: ProvisionStage; stageLabel: string } | { throttle: false; payloadStage: ProvisionStage | null } {
  const payloadStage = extractPayloadProvisionStage(input.payload);
  const rawStageUpdatedAt =
    typeof input.payload?.stage_updated_at === "string"
      ? Date.parse(input.payload.stage_updated_at)
      : Number.NaN;
  const nowMs = input.nowMs ?? Date.now();
  const hasActiveCallbackProgress =
    input.convergenceOperationKind === "provision" &&
    isNonTerminalProvisionStage(payloadStage) &&
    Number.isFinite(rawStageUpdatedAt) &&
    rawStageUpdatedAt <= nowMs + CALLBACK_FUTURE_SKEW_TOLERANCE_MS;

  if (!hasActiveCallbackProgress || !payloadStage) {
    return { throttle: false, payloadStage };
  }

  const freshSkipWindowMs =
    payloadStage === "starting_tunnel"
      ? CALLBACK_STARTING_TUNNEL_SSH_SKIP_MS
      : CALLBACK_FRESH_SSH_SKIP_MS;
  const callbackAgeMs = nowMs - rawStageUpdatedAt;
  const lastFallback = lastCallbackFallbackPoll.get(input.pollKey);
  const withinFreshCallbackWindow =
    callbackAgeMs >= -CALLBACK_FUTURE_SKEW_TOLERANCE_MS &&
    callbackAgeMs < freshSkipWindowMs;
  const fallbackAgeMs = lastFallback !== undefined ? nowMs - lastFallback.atMs : Number.NaN;
  const withinFallbackCooldown =
    lastFallback !== undefined &&
    lastFallback.stage === payloadStage &&
    lastFallback.stageUpdatedAtMs === rawStageUpdatedAt &&
    Number.isFinite(fallbackAgeMs) &&
    fallbackAgeMs >= 0 &&
    fallbackAgeMs < CALLBACK_FALLBACK_SSH_COOLDOWN_MS;

  if (withinFreshCallbackWindow || withinFallbackCooldown) {
    return {
      throttle: true,
      stage: payloadStage,
      stageLabel: formatProvisionStageLabel(payloadStage),
    };
  }

  recordCallbackFallbackPoll(input.pollKey, {
    atMs: nowMs,
    stage: payloadStage,
    stageUpdatedAtMs: rawStageUpdatedAt,
  });
  return { throttle: false, payloadStage };
}
