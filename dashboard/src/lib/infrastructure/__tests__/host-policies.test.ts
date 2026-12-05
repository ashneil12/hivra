import {
  DEFAULT_HOST_POLICY_SETTINGS,
  resolveHostPolicy,
  type HostPolicyRecord,
} from "../host-policies";

describe("host-policies", () => {
  const policies: HostPolicyRecord[] = [
    {
      id: "pol-default",
      name: "Default",
      isDefault: true,
      position: 999,
      matchRules: [],
      settings: { ...DEFAULT_HOST_POLICY_SETTINGS, daemonUpdates: "automatic" },
    },
    {
      id: "pol-prod",
      name: "Prod Linux",
      isDefault: false,
      position: 10,
      matchRules: [
        { field: "tag", value: "prod" },
        { field: "platform", value: "linux" },
      ],
      settings: { ...DEFAULT_HOST_POLICY_SETTINGS, daemonUpdates: "approve", egressMode: "allowlist" },
    },
    {
      id: "pol-override",
      name: "Locked Box",
      isDefault: false,
      position: 20,
      matchRules: [],
      settings: { ...DEFAULT_HOST_POLICY_SETTINGS, daemonUpdates: "pinned", pinnedDaemonVersion: "1.2.3", allowAgents: false },
    },
  ];

  it("resolves host override > first matching ordered rule > workspace default", () => {
    expect(resolveHostPolicy({ id: "h1", policyId: "pol-override", tags: ["prod"], platform: "linux" }, policies)).toMatchObject({
      source: "host",
      settings: { daemonUpdates: "pinned", allowAgents: false },
    });

    expect(resolveHostPolicy({ id: "h2", tags: ["prod"], platform: "linux" }, policies)).toMatchObject({
      source: "rule",
      settings: { daemonUpdates: "approve", egressMode: "allowlist" },
    });

    expect(resolveHostPolicy({ id: "h3", tags: ["prod"], platform: "darwin" }, policies)).toMatchObject({
      source: "default",
      settings: { daemonUpdates: "automatic" },
    });
  });
});
