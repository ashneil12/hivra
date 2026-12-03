/** @jest-environment jsdom */
import posthog from "posthog-js";
import { flushPostHogQueue } from "@/lib/telemetry/posthog-client";
import { fireEvent, render } from "@testing-library/react";
import Link from "next/link";
import HomeAnalytics from "../HomeAnalytics";

const mockCapture = jest.fn();
const mockPosthog = { __loaded: true, capture: mockCapture };
jest.mock("posthog-js", () => ({
  __esModule: true,
  get default() {
    return mockPosthog;
  },
}));

const mockHasAnalyticsConsent = jest.fn();
jest.mock("@/lib/consent/cookie-consent", () => ({
  hasAnalyticsConsent: () => mockHasAnalyticsConsent(),
}));

const mockSendGaEvent = jest.fn();
jest.mock("@/lib/telemetry/ga-client", () => ({
  sendGaEvent: (...args: unknown[]) => mockSendGaEvent(...args),
}));

describe("HomeAnalytics", () => {
  beforeEach(() => {
    flushPostHogQueue(posthog as never);
    jest.clearAllMocks();
    mockPosthog.__loaded = true;
    mockHasAnalyticsConsent.mockReturnValue(false);
  });

  it("captures PostHog CTA clicks and skips GA4 when analytics consent is not granted", () => {
    const { getByText } = render(
      <>
        <HomeAnalytics />
        <Link href="/sign-up" data-cta="hero-primary">Launch an agent</Link>
      </>,
    );

    fireEvent.click(getByText("Launch an agent"));

    expect(mockCapture).toHaveBeenCalledWith("home_cta_clicked", { cta: "hero-primary", href: "/sign-up" });
    expect(mockSendGaEvent).not.toHaveBeenCalled();
  });

  it("sends GA4 cta_click alongside PostHog when analytics consent is granted", () => {
    mockHasAnalyticsConsent.mockReturnValue(true);
    const { getByText } = render(
      <>
        <HomeAnalytics />
        <Link href="/get-started?plan=fleet" data-cta="pricing-larger-checkout">Get started</Link>
      </>,
    );

    fireEvent.click(getByText("Get started"));

    expect(mockCapture).toHaveBeenCalledWith("home_cta_clicked", { cta: "pricing-larger-checkout", href: "/get-started?plan=fleet" });
    expect(mockSendGaEvent).toHaveBeenCalledWith("cta_click", { cta_id: "pricing-larger-checkout", destination: "/get-started?plan=fleet" });
  });
});
