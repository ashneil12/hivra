jest.mock("server-only", () => ({}));

import { buildOutboundEnrollmentCommand, canUseHomeMachineRelay } from "../host-relay-entitlement";

describe("canUseHomeMachineRelay", () => {
  it("allows Builder ($25) cloud holders and active paid/trial plans, refuses Starter and free", () => {
    expect(canUseHomeMachineRelay({ cloudHolderTier: "builder" })).toBe(true);
    expect(canUseHomeMachineRelay({ cloudHolderTier: "starter" })).toBe(false);
    expect(canUseHomeMachineRelay({ plan: "operator", subscriptionStatus: "active" })).toBe(true);
    expect(canUseHomeMachineRelay({ plan: "command", subscriptionStatus: "trialing" })).toBe(true);
    expect(canUseHomeMachineRelay({ plan: "free", subscriptionStatus: "active" })).toBe(false);
    expect(canUseHomeMachineRelay({ plan: "operator", subscriptionStatus: "canceled" })).toBe(false);
  });
});

describe("buildOutboundEnrollmentCommand", () => {
  const prevUrl = process.env.HOST_RELAY_URL;
  const prevSecret = process.env.HOST_RELAY_SECRET;

  afterEach(() => {
    process.env.HOST_RELAY_URL = prevUrl;
    process.env.HOST_RELAY_SECRET = prevSecret;
  });

  it("appends --outbound and derives per-connection secret without leaking master secret", () => {
    process.env.HOST_RELAY_URL = "https://relay.hivra.cloud";
    process.env.HOST_RELAY_SECRET = "s".repeat(40);
    const id = "11111111-1111-4111-8111-111111111111";
    const built = buildOutboundEnrollmentCommand({
      baseCommand: "curl -fsSL https://hivra.cloud/enroll | bash -s -- --token abc",
      connectionId: id,
      generation: 1,
    });
    expect(built.command).toContain("--outbound");
    expect(built.connectorConfig.connectionId).toBe(id);
    expect(built.connectorConfig.secret).not.toBe(process.env.HOST_RELAY_SECRET);
  });
});
