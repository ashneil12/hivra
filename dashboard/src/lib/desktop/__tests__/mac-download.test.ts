import { getDesktopDownloads, getPublishedDesktopPlatforms } from "@/lib/public-project-links";

describe("desktop download availability", () => {
  it.each([{}, { HIVRA_DESKTOP_BROWSER_SIGNIN: "0" }, {
    HIVRA_DESKTOP_BROWSER_SIGNIN: "on", HIVRA_AUTH_MODE: "local",
  }])("hides all desktop downloads where browser sign-in is unavailable: %j", (env) => {
    const downloads = getDesktopDownloads({
      ...env,
      HIVRA_WINDOWS_DOWNLOAD_URL: "https://github.com/ashneil12/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
    });
    expect(downloads.macos).toEqual({ status: "pending", href: null });
    expect(downloads.windows).toEqual({ status: "pending", href: null });
    expect(downloads.linux).toEqual({ status: "pending", href: null });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual([]);
  });

  it("links the verified versioned DMG when browser sign-in is enabled", () => {
    expect(getDesktopDownloads({ HIVRA_DESKTOP_BROWSER_SIGNIN: " ON " }).macos).toEqual({
      status: "published",
      href: "https://github.com/ashneil12/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      label: "For Apple silicon and Intel Macs, macOS 14 or newer.",
    });
  });

  it("represents Windows and Linux as pending when no release URLs are configured", () => {
    const downloads = getDesktopDownloads({ HIVRA_DESKTOP_BROWSER_SIGNIN: "1" });
    expect(downloads.windows).toEqual({ status: "pending", href: null });
    expect(downloads.linux).toEqual({ status: "pending", href: null });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual(["macos"]);
  });

  it("publishes Windows and dual-format Linux downloads when verified HTTPS URLs are configured", () => {
    const winUrl = "https://github.com/ashneil12/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe";
    const appImageUrl = "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage";
    const debUrl = "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb";

    const downloads = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_DOWNLOAD_URL: winUrl,
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: appImageUrl,
      HIVRA_LINUX_DEB_DOWNLOAD_URL: debUrl,
    });

    expect(downloads.windows).toEqual({
      status: "published",
      href: winUrl,
      label: "For Windows 10 and 11 (64-bit).",
    });
    expect(downloads.linux).toEqual({
      status: "published",
      href: appImageUrl,
      actionLabel: "Download AppImage",
      label: "For 64-bit Linux (AppImage and Ubuntu/Debian .deb).",
      alternates: [{ label: "Download .deb (Ubuntu / Debian)", href: debUrl }],
    });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual(["macos", "windows", "linux"]);
  });

  it("supports single-format Linux releases and rejects non-HTTPS URLs", () => {
    const debUrl = "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb";
    const downloads = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_DOWNLOAD_URL: "http://insecure.example/Hivra.exe",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "javascript:alert(1)",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: debUrl,
    });

    expect(downloads.windows).toEqual({ status: "pending", href: null });
    expect(downloads.linux).toEqual({
      status: "published",
      href: debUrl,
      actionLabel: "Download .deb (Ubuntu / Debian)",
      label: "For 64-bit Ubuntu and Debian (.deb).",
    });
  });
});
