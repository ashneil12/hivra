/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import React from "react";
import { render, screen, within } from "@testing-library/react";

import { getDesktopDownloads, type DesktopDownloads } from "@/lib/public-project-links";
import { findBannedClaims } from "@/lib/tools/copy-rules";
import DownloadRoute, { metadata } from "../page";
import DownloadPage from "../DownloadPage";

const mockHeaders = jest.fn();
jest.mock("next/headers", () => ({
  headers: () => mockHeaders(),
}));
jest.mock("next/link", () => {
  const MockLink = ({ href, children, ...rest }: { href: string; children: React.ReactNode; [key: string]: unknown }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  );
  MockLink.displayName = "MockLink";
  return MockLink;
});
jest.mock("@/components/public-site/PublicSite", () => ({
  __esModule: true,
  default: ({ children }: { children: React.ReactNode }) => <div data-testid="public-site">{children}</div>,
}));

const DASH = new RegExp(`${String.fromCharCode(0x2013)}|${String.fromCharCode(0x2014)}`);

const PUBLISHED: DesktopDownloads = {
  macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "1.0.0 · Apple silicon" },
  windows: { status: "pending", href: null },
  linux: { status: "pending", href: null },
};

describe("/download", () => {
  beforeEach(() => {
    mockHeaders.mockReset();
    mockHeaders.mockResolvedValue(new Headers());
  });

  it("offers browser access without a download promise when desktop sign-in is disabled", () => {
    expect(getDesktopDownloads({}).macos.status).toBe("pending");
    render(<DownloadPage />);

    const macos = screen.getByRole("region", { name: "macOS" });
    expect(within(macos).queryByRole("link", { name: "Download for Mac" })).not.toBeInTheDocument();
    expect(macos).toHaveTextContent("Public download coming soon.");
    expect(screen.getByRole("region", { name: "Windows" })).not.toHaveTextContent(/SmartScreen/i);
    expect(screen.getByRole("region", { name: "Linux" })).not.toHaveTextContent(/chmod \+x/i);
    const browser = screen.getByRole("region", { name: "Browser" });
    expect(browser).toHaveTextContent("You can also use Hivra in your browser.");
    expect(within(browser).getByRole("link", { name: "Open Hivra" })).toHaveAttribute("href", "/dashboard");
  });

  it("links a real release, with its label and the install caution, only when one is published", () => {
    render(<DownloadPage downloads={PUBLISHED} />);

    const macos = screen.getByRole("region", { name: "macOS" });
    const link = within(macos).getByRole("link", { name: "Download for Mac" });
    expect(link).toHaveAttribute("href", "https://releases.example.test/Hivra-macOS.dmg");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
    expect(link).toHaveAccessibleDescription("1.0.0 · Apple silicon");
    expect(within(macos).queryByRole("button")).not.toBeInTheDocument();
    expect(macos).not.toHaveTextContent("Public download coming soon.");
    expect(macos).toHaveTextContent(
      "Hivra for Mac is a desktop client for your remote computers. It does not launch a hosted macOS computer.",
    );
  });

  it("carries the md heading, introduction and the keep-the-work-where-it-belongs section", () => {
    render(<DownloadPage />);

    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Hivra on your computer." })).toBeInTheDocument();
    expect(
      screen.getByText(
        "Some work is easier when you can reach your agents without keeping another browser tab open. Use Hivra in your browser or install an app where available.",
      ),
    ).toBeInTheDocument();

    const where = screen.getByRole("region", { name: "Keep the work where it belongs" });
    expect(where).toHaveTextContent("Your Hivra-hosted computers run remotely.");
    expect(where).not.toHaveTextContent(/idle sleep/i);
    expect(where).toHaveTextContent(
      "Individual agent workflows can still stop, fail or reach their own usage limits.",
    );
    expect(where).not.toHaveTextContent(/always-on|always on/i);
    expect(within(where).getByRole("link", { name: "info@hivra.cloud" })).toHaveAttribute("href", "mailto:info@hivra.cloud");
  });

  it("invents no installer, version, platform or waitlist, and writes no dash", () => {
    const { container } = render(<DownloadPage />);
    const text = container.textContent ?? "";
    expect(text).not.toMatch(/waitlist|join the list|notify me|version \d|\bv\d+\.\d/i);
    expect(text).not.toMatch(DASH);
    expect(container.querySelector('a[href^="http"]')).toBeNull();
    expect(container.querySelector("a[download]")).toBeNull();
  });

  it("avoids unsupported availability claims", () => {
    const { container } = render(<DownloadPage />);
    const hits = findBannedClaims(container.textContent ?? "");
    expect(hits).toEqual([]);
    expect(container.textContent).not.toMatch(/\b(?:is|are) (?:now )?(?:available|live|out)\b(?! for)/i);
  });

  it("uses the glossary words", () => {
    const { container } = render(<DownloadPage />);
    expect(container.textContent).not.toMatch(/\b(?:instances?|runtimes?|the box)\b/i);
  });

  it("publishes the finished title from the copy as an absolute title, with the pinned description", () => {
    expect(metadata.title).toEqual({ absolute: "Download Hivra | Desktop Availability" });
    expect(metadata.description).toBe("Find Hivra desktop downloads, system requirements, and browser access.");
  });

  it("renders inside the public frame", async () => {
    render(await DownloadRoute());
    expect(screen.getByTestId("public-site")).toContainElement(screen.getByRole("main"));
  });

  it("advertises the signed DMG on a deployment that supports desktop sign-in", async () => {
    const env = jest.replaceProperty(process, "env", { ...process.env, HIVRA_DESKTOP_BROWSER_SIGNIN: "1", HIVRA_AUTH_MODE: "hosted" });
    try {
      render(await DownloadRoute());
      expect(screen.getByRole("link", { name: "Download for Mac" })).toHaveAttribute(
        "href", "https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      );
    } finally {
      env.restore();
    }
  });

  it("renders Windows and both Linux package formats when published, while preserving copy rules", () => {
    const { container } = render(
      <DownloadPage
        downloads={{
          macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "For Apple silicon and Intel Macs, macOS 14 or newer." },
          windows: {
            status: "published",
            href: "https://releases.example.test/Hivra-setup.exe",
            label: "For Windows 10 and 11 (64-bit).",
            signed: false,
            checksumsHref: "https://releases.example.test/SHA256SUMS.txt",
          },
          linux: {
            status: "published",
            href: "https://releases.example.test/Hivra.AppImage",
            actionLabel: "Download AppImage",
            label: "For 64-bit Linux (AppImage and Ubuntu/Debian .deb).",
            alternates: [{ label: "Download .deb (Ubuntu / Debian)", href: "https://releases.example.test/Hivra.deb" }],
          },
        }}
      />,
    );

    const windows = screen.getByRole("region", { name: "Windows" });
    const winLink = within(windows).getByRole("link", { name: "Download for Windows" });
    expect(winLink).toHaveAttribute("href", "https://releases.example.test/Hivra-setup.exe");
    expect(winLink).toHaveAttribute("target", "_blank");
    expect(winLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(winLink).toHaveAccessibleDescription("For Windows 10 and 11 (64-bit).");
    expect(windows).toHaveTextContent("Not yet verified by Microsoft.");
    expect(windows).toHaveTextContent(/choose Keep, then Keep anyway/i);
    expect(windows).toHaveTextContent(/Windows SmartScreen says.*Windows protected your PC/i);
    expect(windows).toHaveTextContent(/Choose More info, then Run anyway/i);
    expect(windows).toHaveTextContent(/If Smart App Control is on/i);
    expect(within(windows).getByRole("link", { name: "use Hivra in your browser" })).toHaveAttribute("href", "/dashboard");
    const checksumsLink = within(windows).getByRole("link", { name: "SHA-256 checksums" });
    expect(checksumsLink).toHaveAttribute("href", "https://releases.example.test/SHA256SUMS.txt");
    expect(checksumsLink).toHaveAttribute("target", "_blank");
    expect(checksumsLink).toHaveAttribute("rel", "noopener noreferrer");

    const linux = screen.getByRole("region", { name: "Linux" });
    const appImageLink = within(linux).getByRole("link", { name: "Download AppImage" });
    const debLink = within(linux).getByRole("link", { name: "Download .deb (Ubuntu / Debian)" });
    expect(appImageLink).toHaveAttribute("href", "https://releases.example.test/Hivra.AppImage");
    expect(appImageLink).toHaveAccessibleDescription("For 64-bit Linux (AppImage and Ubuntu/Debian .deb).");
    expect(debLink).toHaveAttribute("href", "https://releases.example.test/Hivra.deb");
    expect(debLink).toHaveAttribute("target", "_blank");
    expect(debLink).toHaveAttribute("rel", "noopener noreferrer");
    expect(debLink).toHaveAccessibleDescription("For 64-bit Linux (AppImage and Ubuntu/Debian .deb).");
    expect(linux).toHaveTextContent("chmod +x Hivra_*.AppImage");
    expect(linux).toHaveTextContent("sudo apt install ./Hivra_*.deb");

    const text = container.textContent ?? "";
    expect(text).not.toMatch(DASH);
    expect(text).not.toMatch(/\b(?:instances?|runtimes?|the box)\b/i);
    expect(findBannedClaims(text).filter((hit) => hit.match !== "Windows")).toEqual([]);
  });

  it("omits the Windows unsigned notice once the installer is signed while keeping checksums", () => {
    render(
      <DownloadPage
        downloads={{
          macos: { status: "pending", href: null },
          windows: {
            status: "published",
            href: "https://releases.example.test/Hivra-setup.exe",
            label: "For Windows 10 and 11 (64-bit).",
            signed: true,
            checksumsHref: "https://releases.example.test/SHA256SUMS.txt",
          },
          linux: { status: "pending", href: null },
        }}
      />,
    );

    const windows = screen.getByRole("region", { name: "Windows" });
    expect(windows).not.toHaveTextContent(/Not yet verified by Microsoft/i);
    expect(windows).not.toHaveTextContent(/SmartScreen/i);
    expect(windows).not.toHaveTextContent(/Smart App Control/i);
    expect(within(windows).getByRole("link", { name: "SHA-256 checksums" })).toHaveAttribute(
      "href",
      "https://releases.example.test/SHA256SUMS.txt",
    );
  });

  it("puts the visitor's published OS first with a recommendation badge, and never recommends a pending OS", () => {
    const allPublished: DesktopDownloads = {
      macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "macOS" },
      windows: { status: "published", href: "https://releases.example.test/Hivra-setup.exe", label: "Windows" },
      linux: { status: "published", href: "https://releases.example.test/Hivra.AppImage", label: "Linux" },
    };

    const view = render(<DownloadPage downloads={allPublished} detectedPlatform="windows" />);
    const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(headings.slice(0, 3)).toEqual(["Windows", "macOS", "Linux"]);
    const windows = screen.getByRole("region", { name: "Windows" });
    expect(within(windows).getByText("Recommended for this computer")).toBeInTheDocument();

    // Pending Linux must not be recommended or reordered to the top.
    view.rerender(<DownloadPage downloads={PUBLISHED} detectedPlatform="linux" />);
    const pendingHeadings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
    expect(pendingHeadings.slice(0, 3)).toEqual(["macOS", "Windows", "Linux"]);
    expect(screen.queryByText("Recommended for this computer")).not.toBeInTheDocument();
  });

  it("detects a Linux visitor from request headers on the /download route", async () => {
    mockHeaders.mockResolvedValue(new Headers({ "sec-ch-ua-platform": '"Linux"' }));
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_AUTH_MODE: "hosted",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
    });
    try {
      render(await DownloadRoute());
      const headings = screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
      expect(headings.slice(0, 3)).toEqual(["Linux", "macOS", "Windows"]);
      const linux = screen.getByRole("region", { name: "Linux" });
      expect(within(linux).getByText("Recommended for this computer")).toBeInTheDocument();
      expect(within(linux).getByRole("link", { name: "Download AppImage" })).toBeInTheDocument();
      expect(within(linux).getByRole("link", { name: "Download .deb (Ubuntu / Debian)" })).toBeInTheDocument();
    } finally {
      env.restore();
    }
  });
});
