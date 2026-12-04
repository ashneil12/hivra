/** @jest-environment jsdom */
import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import DownloadsSection from "../DownloadsSection";

test("the unpublished macOS app has no download URL and the browser route remains available", () => {
  render(<DownloadsSection />);
  const button = screen.getByRole("button", { name: "Download for macOS Coming soon" });
  expect(button).toBeDisabled();
  expect(button).toHaveAccessibleDescription("Public download coming soon.");
  expect(screen.queryByRole("link", { name: "Download for Mac" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open Hivra in your browser" })).toHaveAttribute("href", "/dashboard");
});

test("Windows and Linux are visible as pending desktop apps", () => {
  render(<DownloadsSection />);
  expect(screen.getByRole("button", { name: "Download for Windows Coming soon" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Download for Linux Coming soon" })).toBeDisabled();
});

test("a published macOS release is linked with its label", () => {
  render(<DownloadsSection downloads={{
    macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "1.0.0 · Apple silicon" },
    windows: { status: "pending", href: null },
    linux: { status: "pending", href: null },
  }} />);
  const mac = screen.getByRole("link", { name: "Download for Mac" });
  expect(mac).toHaveAttribute("href", "https://releases.example.test/Hivra-macOS.dmg");
  expect(mac).toHaveAttribute("target", "_blank");
  expect(mac).toHaveAttribute("rel", "noopener noreferrer");
  expect(mac).toHaveAccessibleDescription("1.0.0 · Apple silicon");
});

test("published Windows and dual-format Linux releases render all installer links", () => {
  render(<DownloadsSection downloads={{
    macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "macOS" },
    windows: { status: "published", href: "https://releases.example.test/Hivra-setup.exe", label: "Windows 10 and 11 (64-bit)" },
    linux: {
      status: "published",
      href: "https://releases.example.test/Hivra.AppImage",
      actionLabel: "Download AppImage",
      label: "64-bit Linux (AppImage and .deb)",
      alternates: [{ label: "Download .deb (Ubuntu / Debian)", href: "https://releases.example.test/Hivra.deb" }],
    },
  }} />);
  expect(screen.getByRole("link", { name: "Download for Windows" })).toHaveAttribute("href", "https://releases.example.test/Hivra-setup.exe");
  expect(screen.getByRole("link", { name: "Download AppImage" })).toHaveAttribute("href", "https://releases.example.test/Hivra.AppImage");
  expect(screen.getByRole("link", { name: "Download .deb (Ubuntu / Debian)" })).toHaveAttribute("href", "https://releases.example.test/Hivra.deb");
});

test("floats the detected published OS first with a recommendation label and skips pending platforms", () => {
  const view = render(<DownloadsSection detectedPlatform="windows" downloads={{
    macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "macOS" },
    windows: { status: "published", href: "https://releases.example.test/Hivra-setup.exe", label: "Windows" },
    linux: { status: "pending", href: null },
  }} />);
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["For Windows", "For macOS", "For Linux"]);
  expect(screen.getByText("Recommended for this computer")).toBeInTheDocument();

  view.rerender(<DownloadsSection detectedPlatform="linux" downloads={{
    macos: { status: "published", href: "https://releases.example.test/Hivra-macOS.dmg", label: "macOS" },
    windows: { status: "published", href: "https://releases.example.test/Hivra-setup.exe", label: "Windows" },
    linux: { status: "pending", href: null },
  }} />);
  expect(screen.getAllByRole("heading", { level: 3 }).map((h) => h.textContent)).toEqual(["For macOS", "For Windows", "For Linux"]);
  expect(screen.queryByText("Recommended for this computer")).not.toBeInTheDocument();
});

test("shows the Windows unsigned verification notice and checksums until signed, and hides it when signed or pending", () => {
  const view = render(<DownloadsSection downloads={{
    macos: { status: "pending", href: null },
    windows: {
      status: "published",
      href: "https://releases.example.test/Hivra-setup.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: false,
      checksumsHref: "https://releases.example.test/SHA256SUMS.txt",
    },
    linux: { status: "pending", href: null },
  }} />);

  const notice = screen.getByRole("complementary", { name: "Windows verification notice" });
  expect(notice).toHaveTextContent("Not yet verified by Microsoft.");
  expect(notice).toHaveTextContent(/Keep anyway/i);
  expect(notice).toHaveTextContent(/Run anyway/i);
  expect(notice).toHaveTextContent(/Smart App Control/i);
  expect(screen.getByRole("link", { name: "SHA-256 checksums" })).toHaveAttribute(
    "href",
    "https://releases.example.test/SHA256SUMS.txt",
  );

  view.rerender(<DownloadsSection downloads={{
    macos: { status: "pending", href: null },
    windows: {
      status: "published",
      href: "https://releases.example.test/Hivra-setup.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: true,
      checksumsHref: "https://releases.example.test/SHA256SUMS.txt",
    },
    linux: { status: "pending", href: null },
  }} />);
  expect(screen.queryByRole("complementary", { name: "Windows verification notice" })).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "SHA-256 checksums" })).toHaveAttribute(
    "href",
    "https://releases.example.test/SHA256SUMS.txt",
  );

  view.rerender(<DownloadsSection downloads={{
    macos: { status: "pending", href: null },
    windows: { status: "pending", href: null },
    linux: { status: "pending", href: null },
  }} />);
  expect(screen.queryByRole("complementary", { name: "Windows verification notice" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "SHA-256 checksums" })).not.toBeInTheDocument();
});
