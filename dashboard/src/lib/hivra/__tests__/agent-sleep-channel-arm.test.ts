/** @jest-environment node */

const mockUpdateChannelWakeRow = jest.fn();
jest.mock("../channel-wake/store", () => ({
  updateChannelWakeRow: (...args: unknown[]) => mockUpdateChannelWakeRow(...args),
}));

const mockArmChannelsBeforeSleep = jest.fn();
const mockMarkChannelsAfterSleep = jest.fn();
const mockUndoChannelArms = jest.fn();
jest.mock("../channel-wake/lifecycle", () => ({
  armChannelsBeforeSleep: (...args: unknown[]) => mockArmChannelsBeforeSleep(...args),
  markChannelsAfterSleep: (...args: unknown[]) => mockMarkChannelsAfterSleep(...args),
  undoChannelArms: (...args: unknown[]) => mockUndoChannelArms(...args),
}));

import { armGenericChannelsWithIntent } from "../agent-sleep-channel-arm";
import type { ChannelCoverage } from "../channel-wake/lifecycle";

describe("A3-1: armGenericChannelsWithIntent", () => {
  const now = () => Date.parse("2026-12-01T12:00:00Z");
  const target = { vmid: 400, bindingTag: "tag-1", env: {} as never };
  const coverage: ChannelCoverage = {
    covered: ["matrix"],
    telegram: false,
    generic: [
      {
        adapter: {
          channel: "matrix",
          armBeforeSleep: jest.fn(),
          disarmForWake: jest.fn(),
        } as never,
        row: { agent_id: "agent-1", channel: "matrix" } as never,
      },
    ],
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("persists durable arming intent before mutating external webhooks, then persists armed receipt", async () => {
    const order: string[] = [];
    mockUpdateChannelWakeRow.mockImplementation(async (_id: string, _ch: string, _from: string[], patch: { state: string }) => {
      order.push(`db:${patch.state}`);
      return true;
    });
    mockArmChannelsBeforeSleep.mockImplementation(async () => {
      order.push("external:arm");
      return {
        ok: true,
        arms: [{ adapter: coverage.generic[0].adapter, row: coverage.generic[0].row, armId: "arm-1", armData: { hook: "x" } }],
      };
    });

    const result = await armGenericChannelsWithIntent({ agentId: "agent-1", coverage, target, now });

    expect(result.ok).toBe(true);
    expect(order).toEqual(["db:arming", "external:arm", "db:armed"]);
  });

  it("refuses to mutate external webhooks when persisting durable arming intent fails", async () => {
    mockUpdateChannelWakeRow.mockResolvedValueOnce(false);

    const result = await armGenericChannelsWithIntent({ agentId: "agent-1", coverage, target, now });

    expect(result).toEqual({ ok: false, kind: "intent_failed", reason: "channel_arm_intent_failed" });
    expect(mockArmChannelsBeforeSleep).not.toHaveBeenCalled();
  });
});
