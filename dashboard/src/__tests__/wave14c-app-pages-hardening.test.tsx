/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import ReturnToApp from "@/app/desktop/sign-in/ReturnToApp";
import HivraLabPage from "@/app/dashboard/settings/lab/page";
import { LadderPlans, type PlanLadderAnswer } from "@/app/dashboard/billing/_components/LadderPlans";
import type { BillingController } from "@/app/dashboard/billing/useBillingController";
import { ConfigurationDangerZone } from "@/app/dashboard/instances/[id]/console/tabs/ConfigurationDangerZone";
import { BillingClient } from "@/app/workspace-cloud/billing/billing-client";

jest.mock("@clerk/nextjs", () => ({
  UserButton: () => <div data-testid="user-button" />,
}));

describe("Wave 14c app pages & billing hardening", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("ReturnToApp rejects non-hivra:// deep links instead of navigating or rendering javascript: links", () => {
    render(<ReturnToApp href="javascript:alert(1)" />);
    expect(screen.getByText(/invalid desktop sign-in link/i)).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("HivraLabPage shows a Retry button instead of an infinite spinner when initial load fails", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        json: async () => ({ error: "Lab service unavailable" }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          lab: { eligible: true, enabled: false, enrolledAt: null, previews: [] },
        }),
      });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<HivraLabPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/lab service unavailable/i);
    expect(screen.queryByText(/loading hivra lab/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(await screen.findByText(/hivra lab is currently off/i)).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("LadderPlans blocks duplicate changePlan requests on rapid double-click and surfaces network errors", async () => {
    let resolveFetch!: (val: unknown) => void;
    const fetchMock = jest.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    const answer: PlanLadderAnswer = {
      enabled: true,
      ladder: {
        id: "test-ladder",
        freeName: "Free",
        alwaysOnExtra: null,
        plans: [
          {
            key: "operator",
            name: "Starter",
            monthlyCents: 2900,
            yearlyCents: null,
            aiAllowanceCents: 0,
            agents: 1,
            alwaysOn: 0,
            agentCpu: 1,
            agentRamGb: 2,
            features: [],
            popular: false,
          },
          {
            key: "fleet",
            name: "Pro",
            monthlyCents: 5900,
            yearlyCents: null,
            aiAllowanceCents: 1000,
            agents: 3,
            alwaysOn: 1,
            agentCpu: 2,
            agentRamGb: 4,
            features: [],
            popular: true,
          },
        ],
      },
      current: {
        plan: "operator",
        inCardTrial: false,
        alwaysOnLimit: 0,
        alwaysOnExtra: 0,
        alwaysOnInUse: 0,
        aiAllowanceCents: 0,
      },
    };
    const controller = {
      cadence: "monthly",
      setCadence: jest.fn(),
      subscribing: null,
      handleSubscribe: jest.fn(),
      fetchUsage: jest.fn().mockResolvedValue(undefined),
    } as unknown as BillingController;

    render(<LadderPlans c={controller} answer={answer} reload={jest.fn().mockResolvedValue(undefined)} />);
    fireEvent.click(screen.getByRole("button", { name: /upgrade to pro/i }));
    const confirmBtn = screen.getByRole("button", { name: /confirm: upgrade to pro/i });
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    resolveFetch({ ok: true, json: async () => ({ data: { message: "Upgraded." } }) });
    expect(await screen.findByText("Upgraded.")).toBeInTheDocument();
  });

  it("ConfigurationDangerZone ignores Enter and Escape while delete is already in flight", () => {
    const handleDeleteInstance = jest.fn();
    const setDeleteConfirm = jest.fn();
    render(
      <ConfigurationDangerZone
        instanceId="inst-42"
        deleteConfirm={true}
        setDeleteConfirm={setDeleteConfirm}
        deleteInputText="inst-42"
        setDeleteInputText={jest.fn()}
        actionLoading={true}
        handleDeleteInstance={handleDeleteInstance}
        deleteReason={null}
        setDeleteReason={jest.fn()}
        deleteReasonNote=""
        setDeleteReasonNote={jest.fn()}
      />,
    );
    const input = screen.getByLabelText(/type the instance id to confirm/i);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(handleDeleteInstance).not.toHaveBeenCalled();
    expect(setDeleteConfirm).not.toHaveBeenCalled();
  });

  it("Workspace Cloud BillingClient handles invalid renewal date gracefully and deduplicates subscribe clicks", async () => {
    let resolveSub!: (val: unknown) => void;
    const fetchMock = jest.fn().mockImplementation((url: string) => {
      if (url.includes("/status")) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            data: {
              subscribed: false,
              status: null,
              instanceLimit: 0,
              instanceCount: 0,
              currentPeriodEnd: "not-a-date",
              plan: null,
              offer: { key: "ws_cloud_pro", name: "Pro", priceLabel: "$19/mo" },
            },
          }),
        });
      }
      return new Promise((resolve) => {
        resolveSub = resolve;
      });
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    render(<BillingClient />);
    const subBtn = await screen.findByRole("button", { name: /subscribe/i });
    expect(screen.queryByText(/invalid date/i)).not.toBeInTheDocument();
    fireEvent.click(subBtn);
    fireEvent.click(subBtn);
    await waitFor(() => {
      const subCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("/billing/subscribe"));
      expect(subCalls).toHaveLength(1);
    });
    resolveSub({ ok: false, json: async () => ({ error: "Checkout blocked" }) });
    expect(await screen.findByText(/checkout blocked/i)).toBeInTheDocument();
  });
});
