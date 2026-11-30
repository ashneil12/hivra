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
