/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import fs from "fs";
import path from "path";
import React from "react";
import { render, screen, within } from "@testing-library/react";

import { LocaleProvider } from "@/components/i18n/LocaleProvider";
import Footer from "../Footer";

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
    <a data-next-link href={href} {...rest}>
      {children}
    </a>
  );
  MockLink.displayName = "MockLink";
  return MockLink;
});

describe("Footer", () => {
  it("does not depend on runtime date generation for footer copy", () => {
    const footerSource = fs.readFileSync(path.join(__dirname, "..", "Footer.tsx"), "utf8");

    expect(footerSource).not.toContain("new Date()");
  });

  it("links the product, token, status, and stats entries and brands as Hivra", () => {
    render(<Footer tokenSurfaces />);

    expect(screen.getByRole("link", { name: "Ecosystem" })).toHaveAttribute("href", "/ecosystem");
    expect(screen.getByRole("link", { name: "Token" })).toHaveAttribute("href", "/token");
    // Operational status page lives at /status; the live deploy counter is /stats.
    expect(screen.getByRole("link", { name: "Status" })).toHaveAttribute("href", "/status");
    expect(screen.getByRole("link", { name: "Stats" })).toHaveAttribute("href", "/stats");
    expect(screen.getByText(/Powered by Hivra/i)).toBeInTheDocument();
    expect(screen.queryByText(/HermesOS/i)).not.toBeInTheDocument();
  });

  it("links the trust pages from the Company column: About and Security", () => {
    render(<Footer tokenSurfaces />);
    const company = screen.getByRole("navigation", { name: "Company" });

    expect(within(company).getByRole("link", { name: "About" })).toHaveAttribute("href", "/about");
    expect(within(company).getByRole("link", { name: "Security" })).toHaveAttribute("href", "/security");
    expect(within(company).getByRole("link", { name: "Terms" })).toHaveAttribute("href", "/terms");
    expect(within(company).getByRole("link", { name: "Privacy" })).toHaveAttribute("href", "/privacy");
    expect(within(company).getByRole("link", { name: "Contact" })).toHaveAttribute("href", "mailto:info@hivra.cloud");
  });

  it("links the status page next to the changelog entry", () => {
    render(<Footer tokenSurfaces />);

    expect(screen.getByRole("link", { name: "Status" })).toHaveAttribute("href", "/status");
    expect(screen.getByRole("link", { name: "Changelog" })).toHaveAttribute("href", "/changelog");
    expect(screen.getByRole("link", { name: "This week" })).toHaveAttribute("href", "/week");
  });

  it("includes a roadmap link in the footer", () => {
    render(<Footer tokenSurfaces />);

    expect(screen.getByRole("link", { name: "Roadmap" })).toHaveAttribute("href", "/roadmap");
  });

  it("exposes computer, hosting and download routes without a dead GitHub link", () => {
    render(<Footer tokenSurfaces />);
    expect(screen.getByRole("link", { name: "Computers" })).toHaveAttribute("href", "/#computers");
    expect(screen.getByRole("link", { name: "Hosting & self-hosting" })).toHaveAttribute("href", "/#hosting");
    expect(screen.getByRole("link", { name: "GitHub" })).toHaveAttribute("href", "https://github.com/hivra-cloud/hivra");
  });

  it("hides the Mac link when desktop sign-in is disabled", () => {
    render(<Footer tokenSurfaces />);
    expect(screen.queryByRole("link", { name: "Download for Mac" })).not.toBeInTheDocument();
    expect(screen.queryByText(/coming soon/i)).not.toBeInTheDocument();
  });

  it("links the official X account in a new tab", () => {
    render(<Footer tokenSurfaces />);
    const x = screen.getByRole("link", { name: "X (@HivraOS)" });
    expect(x).toHaveAttribute("href", "https://x.com/HivraOS");
    expect(x).toHaveAttribute("target", "_blank");
    expect(x).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("links directly to the Mac installer when only macOS is published", () => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_AUTH_MODE: "hosted",
      HIVRA_WINDOWS_DOWNLOAD_URL: "",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "",
    });
    try {
      render(<Footer />);
      expect(screen.getByRole("link", { name: "Download for Mac" })).toHaveAttribute(
        "href", "https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      );
    } finally {
      env.restore();
    }
  });

  it("links internally to /download when desktop sign-in is enabled with all desktop platforms published", () => {
    const env = jest.replaceProperty(process, "env", {
      ...process.env,
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_AUTH_MODE: "hosted",
    });
    try {
      render(<Footer />);
      const link = screen.getByRole("link", { name: "Download desktop app" });
      expect(link).toHaveAttribute("href", "/download");
      expect(link).not.toHaveAttribute("target", "_blank");
      expect(screen.queryByRole("link", { name: "Download for Mac" })).not.toBeInTheDocument();
    } finally {
      env.restore();
    }
  });

  it("links the changelog next to the roadmap entry", () => {
    render(<Footer tokenSurfaces />);

    expect(screen.getByRole("link", { name: "Changelog" })).toHaveAttribute("href", "/changelog");
  });

  it("renders English structural footer labels regardless of locale", () => {
    render(
      <LocaleProvider initialLocale="zh-CN">
        <Footer />
      </LocaleProvider>
    );

    expect(screen.getByRole("link", { name: "Roadmap" })).toHaveAttribute("href", "/roadmap");
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("href", "/agents");
  });
  it("links the restored hubs sitewide so they are never orphaned", () => {
    render(<Footer tokenSurfaces />);
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute("href", "/agents");
    expect(screen.getByRole("link", { name: "Pricing" })).toHaveAttribute("href", "/pricing");
    expect(screen.getByRole("link", { name: "Free tools" })).toHaveAttribute("href", "/tools");
  });
  it("makes the litepaper discoverable and opens only external sites in a new tab", () => {
    render(<Footer tokenSurfaces />);
    // The litepaper is a static file: a plain link, so no Server Components prefetch 404s.
    expect(screen.getByRole("link", { name: "Litepaper" })).toHaveAttribute("href", "/docs/litepaper/index.html");
    expect(screen.getByRole("link", { name: "Litepaper" })).not.toHaveAttribute("data-next-link");
    expect(screen.getByRole("link", { name: "Pricing" })).toHaveAttribute("data-next-link");
    expect(screen.queryByText("A place of its own.")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Read the litepaper" })).not.toBeInTheDocument();
    // Nibbii is no longer part of Hivra or a token use.
    expect(screen.queryByRole("link", { name: "Nibbii" })).not.toBeInTheDocument();
    const github = screen.getByRole("link", { name: "GitHub" });
    expect(github).toHaveAttribute("href", "https://github.com/hivra-cloud/hivra");
    expect(github).toHaveAttribute("target", "_blank");
    expect(github).toHaveAttribute("rel", "noopener noreferrer");
    screen.getAllByRole("link").filter((link) => link.getAttribute("href")?.startsWith("/")).forEach((link) => {
      expect(link).not.toHaveAttribute("target", "_blank");
    });
  });

});
