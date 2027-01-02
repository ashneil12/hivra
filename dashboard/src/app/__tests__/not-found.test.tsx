/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen } from "@testing-library/react";

import NotFound from "../not-found";
import { OfflineHomeLink } from "../offline/OfflineHomeLink";

jest.mock("next/link", () => {
  const MockLink = ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  );
  MockLink.displayName = "MockLink";
  return MockLink;
});

// The page reuses the public shell; stub the heavy client components so the test
// asserts the 404 content and that the shell is mounted, not their internals.
jest.mock("@/components/InteractiveBackground", () => {
  const Mock = () => <div data-testid="interactive-bg" />;
  Mock.displayName = "InteractiveBackground";
  return { __esModule: true, default: Mock };
});
jest.mock("@/components/layout/LandingHeader", () => {
  const Mock = () => <header data-testid="landing-header" />;
  Mock.displayName = "LandingHeader";
  // The CTA is the real signed-in-aware link; only the header is stubbed.
  const { HomeOrDashboardLink } = jest.requireActual("@/components/layout/LandingHeader");
  return { __esModule: true, default: Mock, HomeOrDashboardLink };
});
jest.mock("@/components/landing/Footer", () => {
  const Mock = () => <footer data-testid="footer" />;
  Mock.displayName = "Footer";
  return { __esModule: true, default: Mock };
});
jest.mock("@/components/i18n/LocaleProvider", () => ({
  __esModule: true,
  LocaleProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

describe("app/not-found", () => {
  const originalUA = window.navigator.userAgent;

  afterEach(() => {
    document.cookie = "__client_uat=; Max-Age=0; path=/";
    Object.defineProperty(window.navigator, "userAgent", {
      value: originalUA,
      configurable: true,
    });
  });

  it("renders a branded 404 inside the Hivra shell with a working back-home link", () => {
    render(<NotFound />);

    expect(screen.getByText(/error 404/i)).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: /wandered off/i }),
    ).toBeInTheDocument();

    // Public shell is mounted (header + footer).
    expect(screen.getByTestId("landing-header")).toBeInTheDocument();
    expect(screen.getByTestId("footer")).toBeInTheDocument();

    const home = screen.getByRole("link", { name: /back to hivra/i });
    expect(home).toHaveAttribute("href", "/");
  });

  it("offers signed-in visitors the dashboard instead of the homepage", () => {
    document.cookie = "__client_uat=1758000000; path=/";
    render(<NotFound />);

    expect(screen.getByRole("link", { name: /open dashboard/i })).toHaveAttribute("href", "/dashboard");
    expect(screen.queryByRole("link", { name: /back to hivra/i })).not.toBeInTheDocument();
  });

  it.each([
    ["HivraMac", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 HivraMac/0.3.0"],
    ["HivraDesktop", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/142 HivraDesktop/0.3.0"],
  ])("suppresses public marketing chrome and root link in %s desktop shells", (_label, ua) => {
    Object.defineProperty(window.navigator, "userAgent", {
      value: ua,
      configurable: true,
    });
    render(<NotFound />);

    expect(screen.queryByTestId("landing-header")).not.toBeInTheDocument();
    expect(screen.queryByTestId("footer")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /open dashboard/i })).toHaveAttribute("href", "/dashboard");
    expect(screen.queryByRole("link", { name: /back to hivra/i })).not.toBeInTheDocument();
  });

  it("hides the /offline home link inside desktop app shells and keeps it in web browsers", () => {
    const { unmount } = render(<OfflineHomeLink />);
    expect(screen.getByRole("link", { name: /back to home/i })).toHaveAttribute("href", "/");
    unmount();

    Object.defineProperty(window.navigator, "userAgent", {
      value: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 HivraDesktop/0.3.0",
      configurable: true,
    });
    render(<OfflineHomeLink />);
    expect(screen.queryByRole("link", { name: /back to home/i })).not.toBeInTheDocument();
  });
});
