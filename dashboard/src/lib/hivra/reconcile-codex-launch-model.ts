import "server-only";

import { inspectGuestLlmApplication } from "@/lib/hivra/guest-llm-transport";
import { createLaunchModelCoordinator } from "@/lib/hivra/launch-model-coordinator";
import { ModelKeyError, resolveCodexGuestTarget } from "@/lib/hivra/model-key-coordinator";
import { createModelKeyStore } from "@/lib/hivra/model-key-store";
import { log } from "@/lib/logger";

const BOOT_PREFLIGHT_TIMEOUT_MS = 5_000;

export type CodexLaunchModelBootResult =
  | { status: "skipped" }
  | { status: "noop"; state: string | null }
  | { status: "deferred"; reason: string }
  | { status: "applied" | "waiting" | "pending"; requestId: string; operationId: string; reason?: string }
  | { status: "failed"; code: string };

/**
 * Best-effort server-side delivery of a saved Codex launch model connection
 * (Hivra credits / BYOK Venice) right after initial boot converges to running.
 *
 * Performs a bounded read-only guest reachability preflight before claiming the
 * single-shot automatic launch lease so a cold Cloudflare tunnel never burns
 * `attempted_at` or strands the launch in `setup_requested` (and never crowds
 * provision-callback's route budget). Reuses `createLaunchModelCoordinator`
 * unchanged so all owner-scoping, allocation binding, atomic promotion, and
 * guest receipt invariants stay in one place.
 */
export async function reconcileCodexLaunchModelAfterBoot(
  params: {
    userId: string;
    agentId: string;
    agentType: string;
    trigger: "poll" | "recovery";
  },
  deps: {
    createCoordinator?: typeof createLaunchModelCoordinator;
    createStore?: typeof createModelKeyStore;
    inspectGuest?: typeof inspectGuestLlmApplication;
  } = {},
): Promise<CodexLaunchModelBootResult> {
  if (params.agentType !== "codex") return { status: "skipped" };

  try {
    const launches = (deps.createCoordinator ?? createLaunchModelCoordinator)();
    const launch = await launches.summary(params.userId, params.agentId);
    if (!launch || launch.state !== "ready_to_apply") {
      return { status: "noop", state: launch?.state ?? null };
    }

    const store = (deps.createStore ?? createModelKeyStore)();
    const target = resolveCodexGuestTarget(await store.agent(params.userId, params.agentId));
    if (!target) {
      return { status: "deferred", reason: "computer_not_ready" };
    }

    const preflightController = new AbortController();
    const preflightTimer = setTimeout(() => preflightController.abort(), BOOT_PREFLIGHT_TIMEOUT_MS);
    let preflight;
    try {
      preflight = await (deps.inspectGuest ?? inspectGuestLlmApplication)(
        target,
        undefined,
        preflightController.signal,
      );
    } finally {
      clearTimeout(preflightTimer);
    }
    if (!preflight.ok) {
      log.info("codex launch model boot reconciliation deferred before claim", {
        source: "hivra/codex-launch-model",
        trigger: params.trigger,
        userId: params.userId,
        agentId: params.agentId,
        requestId: launch.requestId,
        reason: preflight.reason,
      });
      return { status: "deferred", reason: preflight.reason };
    }

    const outcome = await launches.continue(params.userId, params.agentId, launch.requestId, true);
    log.info("codex launch model boot reconciliation finished", {
      source: "hivra/codex-launch-model",
      trigger: params.trigger,
      userId: params.userId,
      agentId: params.agentId,
      requestId: outcome.requestId,
      operationId: outcome.operationId,
      outcomeStatus: outcome.status,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    });
    return {
      status: outcome.status,
      requestId: outcome.requestId,
      operationId: outcome.operationId,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
    };
  } catch (error) {
    const code = error instanceof ModelKeyError ? error.code : "unexpected_error";
    log.warn("codex launch model boot reconciliation did not complete", {
      source: "hivra/codex-launch-model",
      failureType: "codex_launch_model_boot_reconcile_failed",
      trigger: params.trigger,
      userId: params.userId,
      agentId: params.agentId,
      errorCode: code,
    });
    return { status: "failed", code };
  }
}
