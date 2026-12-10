import type Stripe from "stripe";

import {
  isWorkspaceCloudCheckout,
  isWorkspaceCloudSubscription,
  handleWorkspaceCloudSubscriptionChange,
  handleWorkspaceCloudSubscriptionDeleted,
} from "@/lib/services/workspace-cloud-billing-service";
import { supabaseAdmin } from "@/lib/supabase";

jest.mock("@/lib/supabase", () => ({ supabaseAdmin: require("@/test-utils/supabase").createSupabaseMock().admin }));;

jest.mock("@/lib/stripe", () => ({
  getStripe: jest.fn(),
}));

jest.mock("@/lib/pools/pool-service", () => ({
  upsertPool: jest.fn().mockResolvedValue(undefined),
}));

function makeSubscription(overrides: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: "sub_123",
    status: "active",
    customer: "cus_123",
    metadata: { surface: "workspace_cloud", user_id: "user_abc", plan: "ws_cloud_pro" },
    items: {
      data: [
        {
          price: { id: "price_lane_pro" },
          current_period_end: 1893456000, // 2030-01-01
        },
      ],
    },
    ...overrides,
  } as unknown as Stripe.Subscription;
}

describe("workspace-cloud-billing-service", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  describe("lane detection", () => {
    it("routes a checkout session tagged surface=workspace_cloud to the lane", () => {
      expect(
        isWorkspaceCloudCheckout({ metadata: { surface: "workspace_cloud" } } as unknown as Stripe.Checkout.Session)
      ).toBe(true);
    });

    it("leaves Hivra checkouts (no lane surface) for the existing path", () => {
      expect(
        isWorkspaceCloudCheckout({ metadata: { plan: "operator" } } as unknown as Stripe.Checkout.Session)
      ).toBe(false);
    });

    it("detects a lane subscription via metadata.surface", () => {
      expect(isWorkspaceCloudSubscription(makeSubscription())).toBe(true);
    });

    it("does not treat a Hivra subscription as a lane subscription", () => {
      const sub = makeSubscription({ metadata: { user_id: "u" } as Stripe.Metadata });
      // No lane surface and no lane price id → Hivra path.
      expect(isWorkspaceCloudSubscription(sub)).toBe(false);
    });

    it("ignores the price ID — a regular Pro sub is never classified as lane", () => {
      // Regression: lane plans default to the SAME Stripe price IDs as Hivra
      // (operator/fleet), so a regular Hivra Pro sub (no surface metadata)
      // must NOT be read as Workspace Cloud. Classification is metadata-only;
      // the price ID — even one that also belongs to a lane plan — is ignored.
      const regularPro = makeSubscription({
        metadata: { user_id: "u", plan: "operator" } as Stripe.Metadata,
      });
      expect(isWorkspaceCloudSubscription(regularPro)).toBe(false);
    });
  });

  describe("handleWorkspaceCloudSubscriptionChange", () => {
    it("upserts the lane plan's budgets into workspace_cloud_subscriptions", async () => {
      const upsert = jest.fn().mockResolvedValue({ error: null });
      (supabaseAdmin!.from as jest.Mock).mockReturnValue({ upsert });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({ metadata: { surface: "workspace_cloud", user_id: "user_abc", plan: "ws_cloud_power" } as Stripe.Metadata })
      );

      expect(supabaseAdmin!.from).toHaveBeenCalledWith("workspace_cloud_subscriptions");
      const [payload, opts] = upsert.mock.calls[0];
      expect(payload).toMatchObject({
        user_id: "user_abc",
        plan: "ws_cloud_power",
        status: "active",
        stripe_subscription_id: "sub_123",
        stripe_customer_id: "cus_123",
        // Power mirrors Hivra fleet: 4 vCPU / 8192 MB.
        total_cpu_budget: 4,
        total_ram_budget: 8192,
      });
      expect(opts).toEqual({ onConflict: "user_id" });
    });

    it("never accepts an inherited Object.prototype member as the plan key from metadata", async () => {
      // Regression: `plan in WORKSPACE_CLOUD_PLANS` is true for "constructor"
      // and "toString" (inherited), so a bogus metadata plan was written as-is.
      const upsert = jest.fn().mockResolvedValue({ error: null });
      (supabaseAdmin!.from as jest.Mock).mockReturnValue({ upsert });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({
          items: { data: [{ price: { id: "price_unknown" }, current_period_end: 1893456000 }] } as unknown as Stripe.Subscription["items"],
          metadata: { surface: "workspace_cloud", user_id: "user_abc", plan: "constructor" } as Stripe.Metadata,
        })
      );

      expect(upsert.mock.calls[0][0]).toMatchObject({ plan: "ws_cloud_pro" });
    });

    it("maps non-entitling Stripe statuses to canceled", async () => {
      const upsert = jest.fn().mockResolvedValue({ error: null });
      (supabaseAdmin!.from as jest.Mock).mockReturnValue({ upsert });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({ status: "incomplete_expired" })
      );

      expect(upsert.mock.calls[0][0]).toMatchObject({ status: "canceled" });
    });

    it("no-ops (no write) when user_id metadata is missing", async () => {
      const upsert = jest.fn();
      (supabaseAdmin!.from as jest.Mock).mockReturnValue({ upsert });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({ metadata: { surface: "workspace_cloud" } as Stripe.Metadata })
      );

      expect(upsert).not.toHaveBeenCalled();
    });
  });

  describe("handleWorkspaceCloudSubscriptionDeleted", () => {
    it("marks the lane subscription canceled, mirrors pool cancellation, and suspends only workspace_cloud instances", async () => {
      const select = jest.fn().mockResolvedValue({ data: [{ user_id: "user_abc" }], error: null });
      const eq = jest.fn().mockReturnValue({ select });
      const update = jest.fn().mockReturnValue({ eq });

      const instanceFilters: Array<[string, string, unknown]> = [];
      const instanceUpdateChain: Record<string, unknown> = {
        eq: jest.fn((c: string, v: unknown) => { instanceFilters.push(["eq", c, v]); return instanceUpdateChain; }),
        is: jest.fn((c: string, v: unknown) => { instanceFilters.push(["is", c, v]); return instanceUpdateChain; }),
        not: jest.fn((c: string, op: string, v: unknown) => { instanceFilters.push([op, c, v]); return instanceUpdateChain; }),
        then: (resolve: (v: unknown) => void) => resolve({ error: null }),
      };
      const instanceUpdate = jest.fn().mockReturnValue(instanceUpdateChain);

      (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
        if (table === "workspace_cloud_subscriptions") return { update };
        if (table === "hermes_instances") return { update: instanceUpdate };
        return { update: jest.fn() };
      });

      await handleWorkspaceCloudSubscriptionDeleted(makeSubscription());

      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({ status: "canceled" })
      );
      expect(eq).toHaveBeenCalledWith("stripe_subscription_id", "sub_123");
      expect(instanceUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ status: "stopped", lifecycle_state: "suspended", entitlement_reason: "subscription_canceled" })
      );
      expect(instanceFilters).toContainEqual(["eq", "product_surface", "workspace_cloud"]);
      expect(instanceFilters).toContainEqual(["is", "deleted_at", null]);
    });

    it("does not wipe active pool or suspend instances when a superseded subscription matches 0 rows", async () => {
      const { upsertPool } = await import("@/lib/pools/pool-service");
      const select = jest.fn().mockResolvedValue({ data: [], error: null });
      const eq = jest.fn().mockReturnValue({ select });
      const update = jest.fn().mockReturnValue({ eq });
      const instanceUpdate = jest.fn();

      (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
        if (table === "workspace_cloud_subscriptions") return { update };
        if (table === "hermes_instances") return { update: instanceUpdate };
        return { update: jest.fn() };
      });

      await handleWorkspaceCloudSubscriptionDeleted(makeSubscription({ id: "sub_old_superseded" }));

      expect(upsertPool).not.toHaveBeenCalled();
      expect(instanceUpdate).not.toHaveBeenCalled();
    });

    it("ignores superseded canceled subscription updates and zeroes quotas on active cancellation", async () => {
      const { upsertPool } = await import("@/lib/pools/pool-service");
      const upsert = jest.fn().mockResolvedValue({ error: null });
      const maybeSingle = jest.fn().mockResolvedValue({
        data: { stripe_subscription_id: "sub_newer", status: "active" },
        error: null,
      });
      const select = jest.fn().mockReturnValue({ eq: jest.fn().mockReturnValue({ maybeSingle }) });

      (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
        if (table === "workspace_cloud_subscriptions") return { select, upsert };
        return { update: jest.fn() };
      });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({ id: "sub_old", status: "unpaid" })
      );
      expect(upsert).not.toHaveBeenCalled();
      expect(upsertPool).not.toHaveBeenCalled();

      maybeSingle.mockResolvedValueOnce({
        data: { stripe_subscription_id: "sub_123", status: "active" },
        error: null,
      });
      const instanceChain: Record<string, unknown> = {
        eq: jest.fn(() => instanceChain),
        is: jest.fn(() => instanceChain),
        not: jest.fn(() => instanceChain),
        then: (resolve: (v: unknown) => void) => resolve({ error: null }),
      };
      const instanceUpdate = jest.fn().mockReturnValue(instanceChain);
      (supabaseAdmin!.from as jest.Mock).mockImplementation((table: string) => {
        if (table === "workspace_cloud_subscriptions") return { select, upsert };
        if (table === "hermes_instances") return { update: instanceUpdate };
        return {};
      });

      await handleWorkspaceCloudSubscriptionChange(
        makeSubscription({ id: "sub_123", status: "unpaid" })
      );
      expect(upsert.mock.calls[0][0]).toMatchObject({
        status: "canceled",
        instance_limit: 0,
        total_cpu_budget: 0,
        total_ram_budget: 0,
      });
      expect(upsertPool).toHaveBeenCalledWith(
        expect.objectContaining({ cpuBudget: 0, ramBudgetMb: 0, agentSlots: 0, status: "canceled" })
      );
      expect(instanceUpdate).toHaveBeenCalled();
    });
  });
});
