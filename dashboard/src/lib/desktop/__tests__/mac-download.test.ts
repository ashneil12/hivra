import { getDesktopDownloads, getPublishedDesktopPlatforms } from "@/lib/public-project-links";

describe("desktop download availability", () => {
  it.each([{}, { HIVRA_DESKTOP_BROWSER_SIGNIN: "0" }, {
    HIVRA_DESKTOP_BROWSER_SIGNIN: "on", HIVRA_AUTH_MODE: "local",
  }])("hides all desktop downloads where browser sign-in is unavailable: %j", (env) => {
    const downloads = getDesktopDownloads({
      ...env,
      HIVRA_WINDOWS_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
    });
    expect(downloads.macos).toEqual({ status: "pending", href: null });
    expect(downloads.windows).toEqual({ status: "pending", href: null });
    expect(downloads.linux).toEqual({ status: "pending", href: null });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual([]);
  });

  it("publishes verified Mac, Windows, and dual-format Linux downloads by default when browser sign-in is enabled", () => {
    const downloads = getDesktopDownloads({ HIVRA_DESKTOP_BROWSER_SIGNIN: " ON " });
    expect(downloads.macos).toEqual({
      status: "published",
      href: "https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      label: "For Apple silicon and Intel Macs, macOS 14 or newer.",
    });
    expect(downloads.windows).toEqual({
      status: "published",
      href: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: false,
      checksumsHref: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/SHA256SUMS.txt",
    });
    expect(downloads.linux).toEqual({
      status: "published",
      href: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.AppImage",
      actionLabel: "Download AppImage",
      label: "For 64-bit Linux (AppImage and Ubuntu/Debian .deb).",
      alternates: [
        {
          label: "Download .deb (Ubuntu / Debian)",
          href: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.1/Hivra_0.1.1_amd64.deb",
        },
      ],
    });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual(["macos", "windows", "linux"]);
  });

  it("allows overriding release URLs or marking Windows/Linux pending with blank overrides", () => {
    const downloads = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_DOWNLOAD_URL: "",
      HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL: "",
      HIVRA_LINUX_DEB_DOWNLOAD_URL: "",
    });
    expect(downloads.windows).toEqual({ status: "pending", href: null });
    expect(downloads.linux).toEqual({ status: "pending", href: null });
    expect(getPublishedDesktopPlatforms(downloads)).toEqual(["macos"]);
  });

  it("supports single-format Linux overrides and rejects non-HTTPS URLs", () => {
    const debUrl = "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb";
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

  it("supports HIVRA_WINDOWS_SIGNED and checksums URL overrides without leaking mismatched checksums", () => {
    const signedDefault = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_SIGNED: "1",
    });
    expect(signedDefault.windows).toEqual({
      status: "published",
      href: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: true,
      checksumsHref: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/SHA256SUMS.txt",
    });

    const customInstallerOnly = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_DOWNLOAD_URL: "https://releases.example.test/Hivra-custom.exe",
    });
    expect(customInstallerOnly.windows).toEqual({
      status: "published",
      href: "https://releases.example.test/Hivra-custom.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: false,
    });

    const customWithChecksums = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_DOWNLOAD_URL: "https://releases.example.test/Hivra-custom.exe",
      HIVRA_WINDOWS_CHECKSUMS_URL: "https://releases.example.test/SHA256SUMS.txt",
    });
    expect(customWithChecksums.windows).toEqual({
      status: "published",
      href: "https://releases.example.test/Hivra-custom.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: false,
      checksumsHref: "https://releases.example.test/SHA256SUMS.txt",
    });

    const insecureChecksums = getDesktopDownloads({
      HIVRA_DESKTOP_BROWSER_SIGNIN: "1",
      HIVRA_WINDOWS_CHECKSUMS_URL: "http://insecure.example/SHA256SUMS.txt",
    });
    expect(insecureChecksums.windows).toEqual({
      status: "published",
      href: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.1/Hivra_0.1.1_x64-setup.exe",
      label: "For Windows 10 and 11 (64-bit).",
      signed: false,
    });
  });
});
