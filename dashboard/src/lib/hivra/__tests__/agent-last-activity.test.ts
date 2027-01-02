/** @jest-environment node */
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  HIVRA_AGENT_LAST_ACTIVITY_THROTTLE_SECONDS,
  resetAgentLastActivityThrottleForTests,
  touchHivraAgentLastActivity,
} from "../agent-last-activity";

const AGENT_A = "00000000-0000-4000-8000-000000000011";

function mockClient(rpcImpl = jest.fn().mockResolvedValue({ data: true, error: null })) {
  return {
    db: { rpc: rpcImpl } as unknown as SupabaseClient,
    rpc: rpcImpl,
  };
}

describe("touchHivraAgentLastActivity", () => {
  beforeEach(() => {
    resetAgentLastActivityThrottleForTests();
  });

  it("calls touch_hivra_agent_last_activity and debounces monotonic repeats within 15 minutes", async () => {
    const { db, rpc } = mockClient();
    const t0 = new Date("2027-01-02T10:00:00.000Z");

    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: t0 })).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("touch_hivra_agent_last_activity", {
      p_agent_id: AGENT_A,
      p_user_id: "user_1",
      p_activity_at: "2027-01-02T10:00:00.000Z",
      p_throttle_seconds: HIVRA_AGENT_LAST_ACTIVITY_THROTTLE_SECONDS,
    });

    // Backwards and within-15m (including exact +15m boundary) calls are debounced without hitting DB.
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T09:55:00.000Z" })).resolves.toBe(false);
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:15:00.000Z" })).resolves.toBe(false);
    expect(rpc).toHaveBeenCalledTimes(1);

    // Strictly > 15m stale hits RPC again.
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:15:01.000Z" })).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("does not cache failed RPC calls and fails open on missing client, missing rpc, errors, or bad timestamps", async () => {
    await expect(touchHivraAgentLastActivity(null, { agentId: AGENT_A, userId: "user_1" })).resolves.toBe(false);
    await expect(touchHivraAgentLastActivity({} as SupabaseClient, { agentId: AGENT_A, userId: "user_1" })).resolves.toBe(false);

    const { db, rpc } = mockClient();
    await expect(touchHivraAgentLastActivity(db, { agentId: "  ", userId: "user_1" })).resolves.toBe(false);
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "not-a-date" })).resolves.toBe(false);
    expect(rpc).not.toHaveBeenCalled();

    // First call errors -> returns false and does NOT poison debounce cache.
    rpc.mockResolvedValueOnce({ data: null, error: { message: "db busy" } });
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:00:00.000Z" })).resolves.toBe(false);

    // Immediate retry at the same timestamp succeeds.
    rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:00:00.000Z" })).resolves.toBe(true);

    // Thrown exceptions are swallowed.
    rpc.mockRejectedValueOnce(new Error("network down"));
    await expect(touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T11:00:00.000Z" })).resolves.toBe(false);
  });

  it("does not cache data=false responses so cold workers never drift throttle windows or get evicted by bogus ids", async () => {
    const { db, rpc } = mockClient();
    rpc.mockResolvedValueOnce({ data: false, error: null });
    await expect(
      touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:14:00.000Z" }),
    ).resolves.toBe(false);

    // 2 minutes later (DB now >15m stale) MUST still reach the DB RPC because data=false was not cached.
    rpc.mockResolvedValueOnce({ data: true, error: null });
    await expect(
      touchHivraAgentLastActivity(db, { agentId: AGENT_A, userId: "user_1", activityAt: "2027-01-02T10:16:00.000Z" }),
    ).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("normalizes mixed-case agentIds into one throttle bucket and clamps throttleSeconds to Postgres int4 max", async () => {
    const { db, rpc } = mockClient();
    const upperAgent = "00000000-0000-4000-8000-0000000000AB";
    const lowerAgent = upperAgent.toLowerCase();

    await expect(
      touchHivraAgentLastActivity(db, {
        agentId: ` ${upperAgent} `,
        userId: "user_1",
        activityAt: "2026-12-01T10:00:00.000Z",
        throttleSeconds: 9_999_999_999,
      }),
    ).resolves.toBe(true);
    expect(rpc).toHaveBeenCalledWith("touch_hivra_agent_last_activity", {
      p_agent_id: lowerAgent,
      p_user_id: "user_1",
      p_activity_at: "2026-12-01T10:00:00.000Z",
      p_throttle_seconds: 2_147_483_647,
    });

    // Lowercase variant shares the same throttle key and is debounced.
    await expect(
      touchHivraAgentLastActivity(db, {
        agentId: lowerAgent,
        userId: "user_1",
        activityAt: "2026-12-01T10:05:00.000Z",
      }),
    ).resolves.toBe(false);
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
