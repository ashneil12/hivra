import {
  getPublishedDesktopPlatforms,
  type DesktopDownloads,
  type DesktopPlatform,
} from "@/lib/public-project-links";
import type { SidebarDesktopDownload } from "@/components/layout/DashboardSidebar";

export interface HeaderLookup {
  get(name: string): string | null;
}

const DEFAULT_PLATFORM_ORDER: readonly DesktopPlatform[] = ["macos", "windows", "linux"];
const MOBILE_OR_NON_DESKTOP_UA = /\b(?:android|iphone|ipad|ipod|ios|cros|mobile)\b/i;

/**
 * Detects whether a browser request comes from macOS, Windows, or Linux.
 * Prefers the structured `sec-ch-ua-platform` Client Hint when present and
 * falls back to `user-agent`, excluding mobile, tablet, and ChromeOS clients so
 * Android is never mistaken for Linux and iOS is never mistaken for macOS.
 */
export function detectDesktopPlatform({
  secChUaPlatform,
  userAgent,
}: {
  secChUaPlatform?: string | null;
  userAgent?: string | null;
}): DesktopPlatform | null {
  const rawHint = secChUaPlatform ?? "";
  let hs = 0;
  let he = rawHint.length;
  while (hs < he && rawHint.charCodeAt(hs) === 34) hs += 1;
  while (he > hs && rawHint.charCodeAt(he - 1) === 34) he -= 1;
  const hint = rawHint.slice(hs, he).trim().toLowerCase();
  if (hint && hint !== "unknown") {
    if (hint === "macos") return "macos";
    if (hint === "windows") return "windows";
    if (hint === "linux") return "linux";
    if (hint === "android" || hint === "ios" || hint === "chrome os" || hint === "chromium os") {
      return null;
    }
  }

  const ua = userAgent?.trim();
  if (!ua || MOBILE_OR_NON_DESKTOP_UA.test(ua)) return null;
  if (/\bwindows\b|\bwin64\b|\bwow64\b/i.test(ua)) return "windows";
  if (/\bmacintosh\b|\bmac os x\b|\bmacos\b/i.test(ua)) return "macos";
  if (/\blinux\b|\bx11\b|\bubuntu\b|\bfedora\b|\bdebian\b/i.test(ua)) return "linux";
  return null;
}

export function detectDesktopPlatformFromHeaders(headerStore: HeaderLookup): DesktopPlatform | null {
  return detectDesktopPlatform({
    secChUaPlatform: headerStore.get("sec-ch-ua-platform"),
    userAgent: headerStore.get("user-agent"),
  });
}

/**
 * Only recommends the visitor's detected OS when that platform actually has a
 * published installer — never recommends a pending ("coming soon") entry.
 */
export function resolveRecommendedDesktopPlatform(
  downloads: DesktopDownloads,
  detected: DesktopPlatform | null,
): DesktopPlatform | null {
  if (!detected) return null;
  return downloads[detected].status === "published" ? detected : null;
}

export function orderDesktopPlatforms(recommended: DesktopPlatform | null): DesktopPlatform[] {
  if (!recommended) return [...DEFAULT_PLATFORM_ORDER];
  return [recommended, ...DEFAULT_PLATFORM_ORDER.filter((platform) => platform !== recommended)];
}

export function resolveSidebarDesktopDownload(
  downloads: DesktopDownloads,
  detected: DesktopPlatform | null,
): {
  macDownloadHref: string | null;
  desktopDownload: SidebarDesktopDownload | null;
} {
  const published = getPublishedDesktopPlatforms(downloads);
  if (published.length === 0) {
    return { macDownloadHref: null, desktopDownload: null };
  }

  const recommended = resolveRecommendedDesktopPlatform(downloads, detected);

  if (recommended === "macos" && downloads.macos.status === "published") {
    return { macDownloadHref: downloads.macos.href, desktopDownload: null };
  }

  if (recommended === "windows" && downloads.windows.status === "published") {
    return {
      macDownloadHref: null,
      desktopDownload: {
        href: downloads.windows.href,
        label: "Download for Windows",
        shortLabel: "Windows",
        external: true,
      },
    };
  }

  if (recommended === "linux" && downloads.linux.status === "published") {
    const hasMultipleFormats = Boolean(downloads.linux.alternates && downloads.linux.alternates.length > 0);
    return {
      macDownloadHref: null,
      desktopDownload: hasMultipleFormats
        ? { href: "/download", label: "Download for Linux", shortLabel: "Linux", external: false }
        : { href: downloads.linux.href, label: "Download for Linux", shortLabel: "Linux", external: true },
    };
  }

  if (published.length === 1 && published[0] === "macos" && downloads.macos.status === "published") {
    return { macDownloadHref: downloads.macos.href, desktopDownload: null };
  }

  return {
    macDownloadHref: null,
    desktopDownload: { href: "/download", label: "Desktop app", shortLabel: "Desktop", external: false },
  };
}

export interface HeroDesktopDownload {
  href: string;
  label: string;
  external: boolean;
  secondaryHref: string;
  secondaryLabel: string;
}

export function resolveHeroDesktopDownload(
  downloads: DesktopDownloads,
  detected: DesktopPlatform | null,
): HeroDesktopDownload | null {
  if (getPublishedDesktopPlatforms(downloads).length === 0) return null;

  if (detected === "macos" && downloads.macos.status === "published") {
    return {
      href: downloads.macos.href,
      label: "Download for Mac",
      external: true,
      secondaryHref: "/#downloads",
      secondaryLabel: "Also on Windows & Linux",
    };
  }

  if (detected === "windows" && downloads.windows.status === "published") {
    return {
      href: downloads.windows.href,
      label: "Download for Windows",
      external: true,
      secondaryHref: "/#downloads",
      secondaryLabel: "Also on Mac & Linux",
    };
  }

  if (detected === "linux" && downloads.linux.status === "published") {
    return {
      href: "/#downloads",
      label: "Download for Linux",
      external: false,
      secondaryHref: "/download",
      secondaryLabel: "AppImage, .deb, Mac & Windows",
    };
  }

  return {
    href: "/#downloads",
    label: "Download for Mac, Windows & Linux",
    external: false,
    secondaryHref: "/download",
    secondaryLabel: "All downloads",
  };
}
