import {
  getLimit,
  hasCapability,
  registerEntitlementEvaluator,
  resetEntitlementEvaluator,
} from "../entitlements";
import { getExtensionRegistry, resetExtensionRegistry } from "../registry";

describe("open-core extension & entitlement registry", () => {
  afterEach(() => {
    resetEntitlementEvaluator();
    resetExtensionRegistry();
  });

  it("enables all open-source core capabilities by default in self-host mode and supports overrides", () => {
    const ctx = { edition: "self-hosted" as const, accountId: "op-1" };
    expect(hasCapability(ctx, "self_host_updates")).toBe(true);
    expect(hasCapability(ctx, "remote_mcp")).toBe(true);
    expect(hasCapability(ctx, "team_sso")).toBe(false);
    expect(getLimit(ctx, "hosts")).toBeNull();

    registerEntitlementEvaluator({
      hasCapability: (_c, cap) => cap === "team_sso",
      getLimit: (_c, key) => (key === "hosts" ? 10 : null),
    });
    expect(hasCapability(ctx, "team_sso")).toBe(true);
    expect(getLimit(ctx, "hosts")).toBe(10);
  });

  it("registers nav items, settings sections, page props, and MCP tool guards", () => {
    const reg = getExtensionRegistry();
    reg.registerNavItem({ id: "ext-b", label: "B", href: "/b", section: "primary", order: 20 });
    reg.registerNavItem({ id: "ext-a", label: "A", href: "/a", section: "primary", order: 10 });
    expect(reg.getNavItems("primary").map((i) => i.id)).toEqual(["ext-a", "ext-b"]);

    reg.registerPagePropsProvider("home", () => ({ badge: "enterprise" }));
    expect(reg.resolvePageProps("home")).toEqual({ badge: "enterprise" });

    reg.registerMcpToolGuard((tool) => (tool === "hivra_exec_on_host" ? "Blocked by policy." : null));
    expect(reg.evaluateMcpToolGuards("hivra_exec_on_host", { userId: "u1", scopes: [] })).toBe("Blocked by policy.");
    expect(reg.evaluateMcpToolGuards("hivra_list_hosts", { userId: "u1", scopes: [] })).toBeNull();
  });
});
