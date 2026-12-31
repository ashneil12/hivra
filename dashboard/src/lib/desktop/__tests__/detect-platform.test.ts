import type { DesktopDownloads } from "@/lib/public-project-links";
import {
  detectDesktopPlatform,
  detectDesktopPlatformFromHeaders,
  orderDesktopPlatforms,
  resolveHeroDesktopDownload,
  resolveRecommendedDesktopPlatform,
  resolveSidebarDesktopDownload,
} from "../detect-platform";

const ALL_PUBLISHED: DesktopDownloads = {
  macos: {
    status: "published",
    href: "https://github.com/hivra-cloud/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
    label: "macOS",
  },
  windows: {
    status: "published",
    href: "https://github.com/hivra-cloud/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe",
    label: "Windows",
  },
  linux: {
    status: "published",
    href: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
    actionLabel: "Download AppImage",
    label: "Linux",
    alternates: [
      {
        label: "Download .deb (Ubuntu / Debian)",
        href: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb",
      },
    ],
  },
};

const MAC_ONLY: DesktopDownloads = {
  macos: ALL_PUBLISHED.macos,
  windows: { status: "pending", href: null },
  linux: { status: "pending", href: null },
};

const NONE_PUBLISHED: DesktopDownloads = {
  macos: { status: "pending", href: null },
  windows: { status: "pending", href: null },
  linux: { status: "pending", href: null },
};

describe("detectDesktopPlatform", () => {
  it.each([
    ['"macOS"', "macos"],
    ['"Windows"', "windows"],
    ['"Linux"', "linux"],
    ["macOS", "macos"],
    ['"Android"', null],
    ['"iOS"', null],
    ['"Chrome OS"', null],
    ['"Chromium OS"', null],
  ])("reads sec-ch-ua-platform %s -> %s", (hint, expected) => {
    expect(
      detectDesktopPlatform({
        secChUaPlatform: hint,
        // Even with a Linux UA string, an Android hint must never resolve to Linux.
        userAgent: "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36",
      }),
    ).toBe(expected);
  });

  it.each([
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15", "macos"],
    ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/142 Edg/142", "windows"],
    ["Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0", "linux"],
    ["Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Mobile Safari/537.36", null],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148", null],
    ["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1", null],
    ["Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 Chrome/140", null],
    ["", null],
  ])("falls back to user-agent %s -> %s", (userAgent, expected) => {
    expect(detectDesktopPlatform({ userAgent })).toBe(expected);
  });

  it("reads headers from a Headers-compatible store", () => {
    const headerStore = new Headers({
      "sec-ch-ua-platform": '"Windows"',
      "user-agent": "Mozilla/5.0 (X11; Linux x86_64)",
    });
    expect(detectDesktopPlatformFromHeaders(headerStore)).toBe("windows");
  });
});

describe("resolveRecommendedDesktopPlatform and orderDesktopPlatforms", () => {
  it("recommends the detected OS only when it is published", () => {
    expect(resolveRecommendedDesktopPlatform(ALL_PUBLISHED, "windows")).toBe("windows");
    expect(resolveRecommendedDesktopPlatform(MAC_ONLY, "windows")).toBeNull();
    expect(resolveRecommendedDesktopPlatform(MAC_ONLY, "linux")).toBeNull();
    expect(resolveRecommendedDesktopPlatform(MAC_ONLY, "macos")).toBe("macos");
    expect(resolveRecommendedDesktopPlatform(ALL_PUBLISHED, null)).toBeNull();
  });

  it("floats the recommended platform to the top while preserving the rest", () => {
    expect(orderDesktopPlatforms(null)).toEqual(["macos", "windows", "linux"]);
    expect(orderDesktopPlatforms("macos")).toEqual(["macos", "windows", "linux"]);
    expect(orderDesktopPlatforms("windows")).toEqual(["windows", "macos", "linux"]);
    expect(orderDesktopPlatforms("linux")).toEqual(["linux", "macos", "windows"]);
  });
});

describe("resolveSidebarDesktopDownload", () => {
  it("returns no link when nothing is published", () => {
    expect(resolveSidebarDesktopDownload(NONE_PUBLISHED, "windows")).toEqual({
      macDownloadHref: null,
      desktopDownload: null,
    });
  });

  it("tailors the sidebar link to the visitor's published platform", () => {
    expect(resolveSidebarDesktopDownload(ALL_PUBLISHED, "macos")).toEqual({
      macDownloadHref: ALL_PUBLISHED.macos.href,
      desktopDownload: null,
    });

    expect(resolveSidebarDesktopDownload(ALL_PUBLISHED, "windows")).toEqual({
      macDownloadHref: null,
      desktopDownload: {
        href: ALL_PUBLISHED.windows.href,
        label: "Download for Windows",
        shortLabel: "Windows",
        external: true,
      },
    });

    // Dual-format Linux links to /download so the user can choose AppImage or .deb.
    expect(resolveSidebarDesktopDownload(ALL_PUBLISHED, "linux")).toEqual({
      macDownloadHref: null,
      desktopDownload: {
        href: "/download",
        label: "Download for Linux",
        shortLabel: "Linux",
        external: false,
      },
    });

    // Single-format Linux links directly to the published package.
    const singleLinux: DesktopDownloads = {
      ...ALL_PUBLISHED,
      linux: {
        status: "published",
        href: "https://github.com/hivra-cloud/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage",
        label: "Linux",
      },
    };
    expect(resolveSidebarDesktopDownload(singleLinux, "linux")).toEqual({
      macDownloadHref: null,
      desktopDownload: {
        href: singleLinux.linux.href,
        label: "Download for Linux",
        shortLabel: "Linux",
        external: true,
      },
    });
  });

  it("falls back to /download when multiple platforms are live and OS is unknown, or Mac-only when only Mac is live", () => {
    expect(resolveSidebarDesktopDownload(ALL_PUBLISHED, null)).toEqual({
      macDownloadHref: null,
      desktopDownload: {
        href: "/download",
        label: "Desktop app",
        shortLabel: "Desktop",
        external: false,
      },
    });
    expect(resolveSidebarDesktopDownload(MAC_ONLY, "windows")).toEqual({
      macDownloadHref: MAC_ONLY.macos.href,
      desktopDownload: null,
    });
  });
});

describe("resolveHeroDesktopDownload", () => {
  it("returns null when no desktop downloads are published", () => {
    expect(resolveHeroDesktopDownload(NONE_PUBLISHED, "macos")).toBeNull();
  });

  it("tailors the hero download CTA to macOS, Windows, Linux, or unknown devices", () => {
    expect(resolveHeroDesktopDownload(ALL_PUBLISHED, "macos")).toEqual({
      href: ALL_PUBLISHED.macos.href,
      label: "Download for Mac",
      external: true,
      secondaryHref: "/#downloads",
      secondaryLabel: "Also on Windows & Linux",
    });
    expect(resolveHeroDesktopDownload(ALL_PUBLISHED, "windows")).toEqual({
      href: ALL_PUBLISHED.windows.href,
      label: "Download for Windows",
      external: true,
      secondaryHref: "/#downloads",
      secondaryLabel: "Also on Mac & Linux",
    });
    expect(resolveHeroDesktopDownload(ALL_PUBLISHED, "linux")).toEqual({
      href: "/#downloads",
      label: "Download for Linux",
      external: false,
      secondaryHref: "/download",
      secondaryLabel: "AppImage, .deb, Mac & Windows",
    });
    expect(resolveHeroDesktopDownload(ALL_PUBLISHED, null)).toEqual({
      href: "/#downloads",
      label: "Download for Mac, Windows & Linux",
      external: false,
      secondaryHref: "/download",
      secondaryLabel: "All downloads",
    });
  });
});
