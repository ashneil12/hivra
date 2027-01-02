/** @jest-environment jsdom */
import { flushPostHogQueue } from "@/lib/telemetry/posthog-client";
import "@testing-library/jest-dom";
import { render, screen, fireEvent } from "@testing-library/react";
import posthog from "posthog-js";

import { UpgradePaywallModal, type PaywallFeature } from "../UpgradePaywallModal";

jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    capture: jest.fn(),
  },
}));

describe("UpgradePaywallModal", () => {
  beforeEach(() => {
    flushPostHogQueue(posthog as never);
    jest.clearAllMocks();
  });

  it.each([
    ["browser", /web browsing & automation/i],
    ["memory", /persistent memory/i],
    ["cron", /scheduled tasks/i],
    ["agents", /run a fleet of agents/i],
    ["generic", /this feature needs a paid plan/i],
  ] as [PaywallFeature, RegExp][])(
    "renders the %s feature with a plan comparison line and an attributed billing CTA",
    (feature, title) => {
      render(
        <UpgradePaywallModal feature={feature} currentPlan="free" onClose={jest.fn()} />
      );

      expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument();
      expect(screen.getByRole("heading", { name: title })).toBeInTheDocument();
      // Free vs paid comparison, one row each.
      // Every feature is free ($0) on a user's own connected server or self-host;
      // paid plans add Hivra-hosted cloud compute.
      expect(screen.getByText("Free").nextElementSibling).toHaveTextContent(
        feature === "agents" ? "Unlimited on your own server ($0)" : "Free ($0) on your own server"
      );
      expect(screen.getByText("Paid plan · from $9.99/mo").nextElementSibling).toHaveTextContent(
        /included · 2 vCPU total · 8 agents/i
      );
      expect(screen.getByText("Paid feature")).toBeInTheDocument();
      expect(screen.getByRole("link", { name: /see plans, from \$9\.99\/mo/i })).toHaveAttribute(
        "href",
        `/dashboard/billing?from=paywall&feature=${feature}`
      );
    }
  );

  it("captures paywall_viewed on mount and upgrade_clicked on the CTA", () => {
    render(
      <UpgradePaywallModal feature="browser" currentPlan="free" onClose={jest.fn()} />
    );

    expect(posthog.capture).toHaveBeenCalledWith("paywall_viewed", {
      surface: "feature_lock",
      feature: "browser",
      plan: "free",
    });
    expect(posthog.capture).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("link", { name: /see plans/i }));

    expect(posthog.capture).toHaveBeenCalledWith("upgrade_clicked", {
      surface: "feature_lock",
      feature: "browser",
      plan: "free",
      from_plan: "free",
      to_plan: "operator",
    });
    expect(posthog.capture).toHaveBeenCalledTimes(2);
  });

  it("tags a custom surface (second_agent) on both funnel events", () => {
    render(
      <UpgradePaywallModal
        feature="agents"
        surface="second_agent"
        currentPlan="free"
        onClose={jest.fn()}
      />
    );

    expect(screen.getByText(/run a fleet of agents/i)).toBeInTheDocument();
    expect(screen.getByText(/run unlimited agents on your own connected servers for free \(\$0\)/i)).toBeInTheDocument();
    expect(posthog.capture).toHaveBeenCalledWith("paywall_viewed", {
      surface: "second_agent",
      feature: "agents",
      plan: "free",
    });

    fireEvent.click(screen.getByRole("link", { name: /see plans/i }));

    expect(posthog.capture).toHaveBeenCalledWith("upgrade_clicked", {
      surface: "second_agent",
      feature: "agents",
      plan: "free",
      from_plan: "free",
      to_plan: "operator",
    });
  });

  it("captures a null plan when the current plan is unknown", () => {
    render(<UpgradePaywallModal feature="cron" onClose={jest.fn()} />);

    expect(posthog.capture).toHaveBeenCalledWith("paywall_viewed", {
      surface: "feature_lock",
      feature: "cron",
      plan: null,
    });
  });

  it("dismisses quietly via Not now, the X button, and the backdrop — but not card clicks", () => {
    const onClose = jest.fn();
    render(<UpgradePaywallModal feature="memory" currentPlan="free" onClose={onClose} />);

    fireEvent.click(screen.getByRole("button", { name: /not now/i }));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Clicking inside the dialog card must NOT dismiss.
    fireEvent.click(screen.getByRole("dialog"));
    expect(onClose).toHaveBeenCalledTimes(2);

    // Clicking the backdrop does.
    fireEvent.click(screen.getByRole("presentation"));
    expect(onClose).toHaveBeenCalledTimes(3);

    // So does Escape.
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(4);
  });

  it("renders through a body portal so the dashboard header and bottom bar cannot cover it", () => {
    const { container } = render(
      <UpgradePaywallModal feature="browser" currentPlan="free" onClose={jest.fn()} />
    );
    const dialog = screen.getByRole("dialog");
    expect(container).not.toContainElement(dialog);
    expect(dialog.closest("[data-hermes-portal-root]")).not.toBeNull();
  });

  it("names the X button exactly 'Close' and keeps 'Not now' a real button", () => {
    render(<UpgradePaywallModal feature="cron" currentPlan="free" onClose={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Close" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Not now" })).toHaveAttribute("type", "button");
  });
});
