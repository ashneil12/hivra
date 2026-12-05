import {
  armChannelsBeforeSleep,
  markChannelsAfterSleep,
  undoChannelArms,
  type ChannelCoverage,
  type PreSleepArm,
} from "./channel-wake/lifecycle";
import { updateChannelWakeRow } from "./channel-wake/store";
import type { ChannelWakeTargetRef } from "./channel-wake/types";

export type PreSleepArmResult =
  | { ok: true; arms: PreSleepArm[] }
  | { ok: false; kind: "intent_failed" | "not_idle"; reason: string };

const PRE_ARM_FROM_STATES = ["idle", "pending_arm", "armed", "disarm_failed"] as const;
const ARMED_FROM_STATES = ["arming", "idle", "pending_arm", "armed", "disarm_failed"] as const;

async function clearArmingIntent(agentId: string, channels: readonly string[]): Promise<void> {
  await Promise.all(
    channels.map((channel) =>
      updateChannelWakeRow(agentId, channel as Parameters<typeof updateChannelWakeRow>[1], ["arming"], {
        state: "idle",
        pending_since: null,
        last_error: null,
      }).catch(() => false),
    ),
  );
}

/**
 * Persists durable "arming" intent BEFORE mutating external channel webhooks,
 * then records the resulting "armed" metadata immediately after arming succeeds.
 * Must only be called AFTER the agent sleep lease has been claimed.
 */
export async function armGenericChannelsWithIntent(input: {
  agentId: string;
  coverage: ChannelCoverage;
  target: ChannelWakeTargetRef;
  now: () => number;
}): Promise<PreSleepArmResult> {
  const { agentId, coverage, target, now } = input;
  const preSleepChannels = coverage.generic
    .filter(({ adapter }) => Boolean(adapter.armBeforeSleep))
    .map(({ adapter }) => adapter.channel);

  const markedArming: string[] = [];
  for (const channel of preSleepChannels) {
    const saved = await updateChannelWakeRow(agentId, channel, PRE_ARM_FROM_STATES, {
      state: "arming",
      pending_since: new Date(now()).toISOString(),
      last_error: null,
    }).catch(() => false);
    if (!saved) {
      await clearArmingIntent(agentId, markedArming);
      return { ok: false, kind: "intent_failed", reason: "channel_arm_intent_failed" };
    }
    markedArming.push(channel);
  }

  const armed = await armChannelsBeforeSleep(coverage, target).catch(() => ({
    ok: false as const,
    reason: "channel_arm_failed",
  }));
  if (!armed.ok) {
    await clearArmingIntent(agentId, markedArming);
    return { ok: false, kind: "not_idle", reason: armed.reason };
  }

  if (armed.arms.length > 0) {
    const persisted = await Promise.all(
      armed.arms.map((arm) =>
        updateChannelWakeRow(agentId, arm.adapter.channel, ARMED_FROM_STATES, {
          state: "armed",
          arm_id: arm.armId,
          arm_data: arm.armData,
          pending_since: null,
          next_attempt_at: null,
          last_error: null,
        }).catch(() => false),
      ),
    );
    if (!persisted.every(Boolean)) {
      await undoChannelArms(armed.arms);
      await clearArmingIntent(agentId, markedArming);
      return { ok: false, kind: "intent_failed", reason: "channel_mark_failed" };
    }
  }

  return { ok: true, arms: armed.arms };
}

export async function reconcilePreSleepArmsAfterOutcome(input: {
  agentId: string;
  coverage: ChannelCoverage;
  arms: readonly PreSleepArm[];
  outcome: { outcome: string; state?: string };
  now: () => number;
}): Promise<void> {
  const { agentId, coverage, arms, outcome, now } = input;
  if (arms.length === 0 || outcome.outcome === "slept") return;
  if (outcome.state === "napping" || outcome.state === "hibernated" || (outcome.outcome === "failed" && !outcome.state)) {
    await markChannelsAfterSleep(agentId, coverage, arms, { now }).catch(() => false);
  } else {
    await undoChannelArms(arms);
  }
}
