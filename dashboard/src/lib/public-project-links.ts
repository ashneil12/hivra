import { desktopBrowserSignInEnabled } from "./desktop/browser-sign-in-enabled";

/**
 * Public website destinations, verified independently of the private Git remote.
 *
 * Public source verified on 2026-09-21 at github.com/ashneil12/hivra.
 * Desktop download links require desktop browser sign-in on this deployment.
 *
 * Replace a pending entry only after its public destination is verified. A stars
 * snapshot must come from that repository's public GitHub API response. Unknown
 * is null, never a fabricated zero. Rendering does not depend on an API request.
 */
export type GitHubStars = Readonly<{ count: number; checkedAt: string }>;

export type PublicRepository =
  | Readonly<{ status: "pending"; href: null; stars: null }>
  | Readonly<{
      status: "published";
      href: `https://github.com/${string}/${string}`;
      stars: GitHubStars | null;
    }>;

export type DesktopPlatform = "macos" | "windows" | "linux";

export type DesktopDownloadLink = Readonly<{
  label: string;
  href: `https://${string}`;
}>;

export type DesktopRelease =
  | Readonly<{ status: "pending"; href: null }>
  | Readonly<{
      status: "published";
      href: `https://${string}`;
      /** Public release label, including architecture when relevant. */
      label: string;
      /** Optional primary button label override (defaults to "Download for <Platform>"). */
      actionLabel?: string;
      /** Additional package formats for the same platform (e.g., Linux .deb alongside AppImage). */
      alternates?: readonly DesktopDownloadLink[];
    }>;

export type DesktopDownloads = Readonly<Record<DesktopPlatform, DesktopRelease>>;

function parsePublishedHttpsUrl(raw: string | undefined): `https://${string}` | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" ? (trimmed as `https://${string}`) : null;
  } catch {
    return null;
  }
}

export function getPublishedDesktopPlatforms(downloads: DesktopDownloads): DesktopPlatform[] {
  return (["macos", "windows", "linux"] as const).filter((platform) => downloads[platform].status === "published");
}

const DEFAULT_WINDOWS_DOWNLOAD_URL =
  "https://github.com/ashneil12/hivra/releases/download/windows-v0.1.0/Hivra_0.1.0_x64-setup.exe" as const;
const DEFAULT_LINUX_APPIMAGE_DOWNLOAD_URL =
  "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.AppImage" as const;
const DEFAULT_LINUX_DEB_DOWNLOAD_URL =
  "https://github.com/ashneil12/hivra/releases/download/linux-v0.1.0/Hivra_0.1.0_amd64.deb" as const;

function resolveReleaseUrl(
  override: string | undefined,
  fallback: `https://${string}`,
): `https://${string}` | null {
  return override !== undefined ? parsePublishedHttpsUrl(override) : fallback;
}

export function getDesktopDownloads(env: Record<string, string | undefined> = process.env): DesktopDownloads {
  const desktopEnabled = desktopBrowserSignInEnabled(env) && env.HIVRA_AUTH_MODE?.trim().toLowerCase() !== "local";
  if (!desktopEnabled) {
    return {
      macos: { status: "pending", href: null },
      windows: { status: "pending", href: null },
      linux: { status: "pending", href: null },
    };
  }

  const windowsHref = resolveReleaseUrl(env.HIVRA_WINDOWS_DOWNLOAD_URL, DEFAULT_WINDOWS_DOWNLOAD_URL);
  const linuxAppImageHref = resolveReleaseUrl(env.HIVRA_LINUX_APPIMAGE_DOWNLOAD_URL, DEFAULT_LINUX_APPIMAGE_DOWNLOAD_URL);
  const linuxDebHref = resolveReleaseUrl(env.HIVRA_LINUX_DEB_DOWNLOAD_URL, DEFAULT_LINUX_DEB_DOWNLOAD_URL);

  let linux: DesktopRelease = { status: "pending", href: null };
  if (linuxAppImageHref && linuxDebHref) {
    linux = {
      status: "published",
      href: linuxAppImageHref,
      actionLabel: "Download AppImage",
      label: "For 64-bit Linux (AppImage and Ubuntu/Debian .deb).",
      alternates: [{ label: "Download .deb (Ubuntu / Debian)", href: linuxDebHref }],
    };
  } else if (linuxAppImageHref) {
    linux = {
      status: "published",
      href: linuxAppImageHref,
      actionLabel: "Download AppImage",
      label: "For 64-bit Linux (AppImage).",
    };
  } else if (linuxDebHref) {
    linux = {
      status: "published",
      href: linuxDebHref,
      actionLabel: "Download .deb (Ubuntu / Debian)",
      label: "For 64-bit Ubuntu and Debian (.deb).",
    };
  }

  return {
    macos: {
      status: "published",
      href: "https://github.com/ashneil12/hivra/releases/download/mac-v0.3.0/Hivra.dmg",
      label: "For Apple silicon and Intel Macs, macOS 14 or newer.",
    },
    windows: windowsHref
      ? {
          status: "published",
          href: windowsHref,
          label: "For Windows 10 and 11 (64-bit).",
        }
      : { status: "pending", href: null },
    linux,
  };
}

export const PUBLIC_PROJECT_LINKS: Readonly<{
  repository: PublicRepository;
  browser: string;
  /** Official X account, the same handle as twitter:site in app/layout.tsx. */
  x: `https://x.com/${string}`;
}> = {
  repository: { status: "published", href: "https://github.com/ashneil12/hivra", stars: null },
  browser: "/dashboard",
  x: "https://x.com/HivraOS",
};

export const SELF_HOST_QUICKSTART_URL = "https://github.com/ashneil12/hivra/blob/main/docs/self-host/QUICKSTART.md";

/** Official profiles for Organization structured data (schema.org sameAs). */
export function officialProfileLinks(): string[] {
  const { x, repository } = PUBLIC_PROJECT_LINKS;
  return repository.status === "published" ? [x, repository.href] : [x];
}
