import { armChannelsBeforeSleep, type ChannelCoverage } from "@/lib/hivra/channel-wake/lifecycle";
import type { ChannelWakeRow } from "@/lib/hivra/channel-wake/store";
import type { ChannelWakeAdapter } from "@/lib/hivra/channel-wake/types";

describe("Wave 7B Hivra computers & remote ops regressions", () => {
  it("refuses to arm two doorbell-backed channels simultaneously on the same VMID", async () => {
    const makeAdapter = (channel: "email" | "discord"): ChannelWakeAdapter => ({
      channel,
      probeTag: `hermes:${channel}`,
      detector: "host-doorbell",
      catchUp: "native",
      needsServerDisarm: false,
      socketBased: false,
      credKeys: [],
      coverageBlockers: () => [],
      hostFactsPerl: "1",
      verifyClear: jest.fn().mockResolvedValue(true),
      armBeforeSleep: jest.fn().mockResolvedValue({ ok: true, armData: {} }),
      disarmForWake: jest.fn().mockResolvedValue({ ok: true }),
    });
    const makeRow = (channel: "email" | "discord"): ChannelWakeRow => ({
      agent_id: "00000000-0000-4000-8000-000000000010",
      user_id: "user_1",
      channel,
      enabled: true,
      state: "idle",
      cred_fp: "fp-1",
      arm_id: null,
      arm_data: {},
      blocked_until: null,
      pending_since: null,
      next_attempt_at: null,
      last_error: null,
      updated_at: "2026-01-01T00:00:00Z",
    } as ChannelWakeRow);

    const emailAdapter = makeAdapter("email");
    const discordAdapter = makeAdapter("discord");
    const coverage: ChannelCoverage = {
      covered: ["hermes:email", "hermes:discord"],
      telegram: false,
      generic: [
        { adapter: emailAdapter, row: makeRow("email") },
        { adapter: discordAdapter, row: makeRow("discord") },
      ],
    };

    const res = await armChannelsBeforeSleep(coverage, {
      vmid: 105,
      bindingTag: "hivra-test",
      env: {},
    });
    expect(res).toEqual({ ok: false, reason: "doorbell_multi_channel_conflict" });
    expect(emailAdapter.armBeforeSleep).not.toHaveBeenCalled();
    expect(discordAdapter.armBeforeSleep).not.toHaveBeenCalled();
  });
});
