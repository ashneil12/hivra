/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen } from "@testing-library/react";

import DashboardLayout from "../layout";
import { auth, currentUser } from "@clerk/nextjs/server";
import { cookies, headers } from "next/headers";
import { isOpsAdminUser } from "@/lib/ops-access";

jest.mock("@clerk/nextjs/server", () => {
  const authMock = jest.fn();
  (authMock as jest.Mock & { protect: jest.Mock }).protect = jest.fn();

  return {
    auth: authMock,
    currentUser: jest.fn(),
  };
});

jest.mock("@/components/layout/ClientLayoutWrapper", () => ({
  ClientLayoutWrapper: ({
    children,
    showOpsLink,
    userEmail,
    macDownloadHref,
    desktopDownload,
  }: {
    children: React.ReactNode;
    showOpsLink?: boolean;
    userEmail?: string;
    macDownloadHref?: string | null;
    desktopDownload?: { href: string; label: string; shortLabel: string; external: boolean } | null;
  }) => (
    <div
      data-testid="layout-wrapper"
      data-show-ops-link={String(showOpsLink)}
      data-user-email={userEmail ?? ""}
      data-mac-download-href={macDownloadHref ?? ""}
      data-desktop-download={desktopDownload ? JSON.stringify(desktopDownload) : ""}
    >
      {children}
    </div>
  ),
}));

jest.mock("@/components/i18n/LocaleProvider", () => ({
  LocaleProvider: ({
    children,
    initialLocale,
  }: {
    children: React.ReactNode;
    initialLocale?: string;
  }) => (
    <div data-testid="dashboard-locale-provider" data-initial-locale={initialLocale ?? ""}>
      {children}
    </div>
  ),
}));

jest.mock("@/app/providers/PostHogIdentify", () => ({
  PostHogIdentify: () => null,
}));

jest.mock("@/components/auth/AuthClerkProvider", () => ({
  AuthClerkProvider: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="auth-clerk-provider">{children}</div>
  ),
}));

jest.mock("next/headers", () => ({
  cookies: jest.fn(),
  headers: jest.fn(),
}));

jest.mock("@/lib/ops-access", () => ({
  // Keep the real verifiedPrimaryEmailOf: the routes use it to read the admin email.
  ...jest.requireActual("@/lib/ops-access"),
  isOpsAdminUser: jest.fn(),
}));

describe("DashboardLayout", () => {
  const mockedAuth = auth as unknown as jest.Mock & { protect: jest.Mock };
  const mockedCurrentUser = currentUser as jest.Mock;
  const mockedCookies = cookies as unknown as jest.Mock;
  const mockedHeaders = headers as unknown as jest.Mock;
  const mockedIsOpsAdminUser = isOpsAdminUser as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockedAuth.mockResolvedValue({ userId: "user_123" });
    mockedAuth.protect.mockResolvedValue(undefined);
    mockedCurrentUser.mockResolvedValue({
      firstName: "Ash",
      primaryEmailAddress: { emailAddress: "admin@example.com", verification: { status: "verified" } },
    });
    mockedCookies.mockResolvedValue({
      get: jest.fn().mockReturnValue(undefined),
    });
    mockedHeaders.mockResolvedValue({
      get: jest.fn().mockReturnValue(null),
    });
    mockedIsOpsAdminUser.mockReturnValue(false);
  });

  it("hides the incidents link for non-admin dashboard users", async () => {
    const ui = await DashboardLayout({
      children: <div>Dashboard child</div>,
    });

    render(ui);

    expect(screen.getByTestId("auth-clerk-provider")).toBeInTheDocument();
    expect(screen.getByTestId("layout-wrapper")).toHaveAttribute("data-show-ops-link", "false");
    expect(screen.getByText("Dashboard child")).toBeInTheDocument();
    expect(mockedAuth.protect).toHaveBeenCalledTimes(1);
    expect(mockedCurrentUser).toHaveBeenCalledTimes(1);
  });

  it("exposes the incidents link for the configured ops admin", async () => {
    mockedIsOpsAdminUser.mockReturnValue(true);

    const ui = await DashboardLayout({
      children: <div>Dashboard child</div>,
    });

    render(ui);

    expect(screen.getByTestId("auth-clerk-provider")).toBeInTheDocument();
    expect(screen.getByTestId("layout-wrapper")).toHaveAttribute("data-show-ops-link", "true");
    expect(mockedIsOpsAdminUser).toHaveBeenCalledWith({
      userId: "user_123",
      email: 'admin@example.com',
    });
  });

  it("still shows the first email address when no primary address is present, but never offers it to the admin check", async () => {
    mockedCurrentUser.mockResolvedValue({
      firstName: "Ash",
      emailAddresses: [{ emailAddress: "fallback@hermesos.cloud" }],
    });

    const ui = await DashboardLayout({
      children: <div>Dashboard child</div>,
    });

    render(ui);

    // The sidebar can show any address the person has.
    expect(screen.getByTestId("layout-wrapper")).toHaveAttribute(
      "data-user-email",
      "fallback@hermesos.cloud"
    );
    // The admin check only ever gets a verified primary email.
    expect(mockedIsOpsAdminUser).toHaveBeenCalledWith({
      userId: "user_123",
      email: null,
    });
  });

  it("does not offer an unverified primary email to the admin check", async () => {
    mockedCurrentUser.mockResolvedValue({
      firstName: "Ash",
      primaryEmailAddress: { emailAddress: "admin@example.com", verification: { status: "unverified" } },
    });

    const ui = await DashboardLayout({
      children: <div>Dashboard child</div>,
    });

    render(ui);

    expect(mockedIsOpsAdminUser).toHaveBeenCalledWith({ userId: "user_123", email: null });
  });

  it("wraps the dashboard shell with the saved site language", async () => {
    mockedCookies.mockResolvedValue({
      get: jest.fn((name: string) => (name === "hermes_locale" ? { value: "zh-CN" } : undefined)),
    });

    const ui = await DashboardLayout({
      children: <div>Dashboard child</div>,
    });

    render(ui);

    expect(screen.getByTestId("dashboard-locale-provider")).toHaveAttribute(
      "data-initial-locale",
      "zh-CN"
    );
  });

  it("tailors the sidebar desktop download link to the visitor's OS when published", async () => {
    const winUrl = "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe";
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_AUTH_MODE: "hosted",
      HIVRA_WINDOWS_DOWNLOAD_URL: winUrl,
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
    });
    try {
      mockedHeaders.mockResolvedValue({
        get: jest.fn((name: string) => (name === "sec-ch-ua-platform" ? '"Windows"' : null)),
      });
      const winView = render(await DashboardLayout({ children: <div>Child</div> }));
      expect(screen.getByTestId("layout-wrapper")).toHaveAttribute("data-mac-download-href", "");
      expect(JSON.parse(screen.getByTestId("layout-wrapper").getAttribute("data-desktop-download") || "null")).toEqual({
        href: winUrl,
        label: "Download for Windows",
        shortLabel: "Windows",
        external: true,
      });
      winView.unmount();

      mockedHeaders.mockResolvedValue({
        get: jest.fn((name: string) => (name === "user-agent" ? "Mozilla/5.0 (X11; Ubuntu; Linux x86_64)" : null)),
      });
      const linuxView = render(await DashboardLayout({ children: <div>Child</div> }));
      expect(JSON.parse(screen.getByTestId("layout-wrapper").getAttribute("data-desktop-download") || "null")).toEqual({
        href: "/download",
        label: "Download for Linux",
        shortLabel: "Linux",
        external: false,
      });
      linuxView.unmount();

      mockedHeaders.mockResolvedValue({
        get: jest.fn((name: string) => (name === "sec-ch-ua-platform" ? '"macOS"' : null)),
      });
      render(await DashboardLayout({ children: <div>Child</div> }));
      expect(screen.getByTestId("layout-wrapper")).toHaveAttribute(
        "data-mac-download-href",
        "https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      );
      expect(screen.getByTestId("layout-wrapper")).toHaveAttribute("data-desktop-download", "");
    } finally {
      env.restore();
    }
  });
});
