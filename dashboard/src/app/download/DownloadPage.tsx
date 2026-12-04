import type { ReactNode } from "react";
import { Download } from "lucide-react";

import { WindowsUnsignedNotice } from "@/components/desktop/WindowsUnsignedNotice";
import { ActionLinks } from "@/components/public-editorial/ActionLinks";
import { orderDesktopPlatforms, resolveRecommendedDesktopPlatform } from "@/lib/desktop/detect-platform";
import { getDesktopDownloads, PUBLIC_PROJECT_LINKS, type DesktopDownloads, type DesktopPlatform } from "@/lib/public-project-links";
import editorial from "../../components/public-editorial/secondary-site.module.css";
import styles from "./download.module.css";

const SUPPORT_EMAIL = "info@hivra.cloud";

const PLATFORM_META: Record<DesktopPlatform, { name: string; downloadName: string }> = {
  macos: { name: "macOS", downloadName: "Mac" },
  windows: { name: "Windows", downloadName: "Windows" },
  linux: { name: "Linux", downloadName: "Linux" },
};

/**
 * Published installers are shown only when desktop sign-in is available; pending
 * platforms say so plainly rather than inventing a release.
 */
export default function DownloadPage({
  downloads = getDesktopDownloads(),
  browserHref = PUBLIC_PROJECT_LINKS.browser,
  paidSleep = false,
  detectedPlatform = null,
}: {
  downloads?: DesktopDownloads;
  browserHref?: string;
  paidSleep?: boolean;
  detectedPlatform?: DesktopPlatform | null;
}): ReactNode {
  const recommended = resolveRecommendedDesktopPlatform(downloads, detectedPlatform);
  const orderedPlatforms = orderDesktopPlatforms(recommended);

  return (
    <main className={editorial.main} id="main-content">
      <header className={editorial.masthead}>
        <h1>Hivra on your computer.</h1>
        <p>
          Some work is easier when you can reach your agents without keeping another browser tab open.
          {" Use Hivra in your browser or install an app where available."}
        </p>
      </header>

      <div className={styles.sections}>
        {orderedPlatforms.map((id) => {
          const { name, downloadName } = PLATFORM_META[id];
          const release = downloads[id];
          const isRecommended = id === recommended;
          return (
            <section key={id} className={styles.section} aria-labelledby={`download-${id}-heading`}>
              <h2 id={`download-${id}-heading`}>{name}</h2>
              <div className={styles.body}>
                {release.status === "published" ? (
                  <div
                    className={styles.state}
                    data-state={release.status}
                    data-recommended={isRecommended ? "true" : undefined}
                  >
                    {isRecommended ? (
                      <span className={styles.recommended}>Recommended for this computer</span>
                    ) : null}
                    <p id={`download-${id}-status`}>{release.label}</p>
                    <div className={styles.stateActions}>
                      <a
                        className={styles.stateButton}
                        href={release.href}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-describedby={`download-${id}-status`}
                      >
                        {release.actionLabel ?? `Download for ${downloadName}`}
                        <Download size={17} aria-hidden="true" />
                      </a>
                      {release.alternates?.map((alternate) => (
                        <a
                          key={alternate.href}
                          className={styles.stateButton}
                          href={alternate.href}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-describedby={`download-${id}-status`}
                        >
                          {alternate.label}
                          <Download size={17} aria-hidden="true" />
                        </a>
                      ))}
                    </div>
                  </div>
                ) : (
                  <p>Public download coming soon.</p>
                )}
                {id === "macos" && release.status === "published" ? (
                  <p>
                    Hivra for Mac is a desktop client for your remote computers. It does not launch a hosted macOS computer.
                  </p>
                ) : null}
                {id === "windows" && release.status === "published" ? (
                  release.signed === true ? (
                    release.checksumsHref ? (
                      <p>
                        <a href={release.checksumsHref} target="_blank" rel="noopener noreferrer">
                          SHA-256 checksums
                        </a>
                      </p>
                    ) : null
                  ) : (
                    <WindowsUnsignedNotice
                      variant="editorial"
                      browserHref={browserHref}
                      checksumsHref={release.checksumsHref}
                    />
                  )
                ) : null}
                {id === "linux" && release.status === "published" ? (
                  <p>
                    For the AppImage, mark it executable first (<code>chmod +x Hivra_*.AppImage</code>). On Ubuntu or Debian, install the .deb package with <code>sudo apt install ./Hivra_*.deb</code>.
                  </p>
                ) : null}
              </div>
            </section>
          );
        })}

        <section className={styles.section} aria-labelledby="download-browser-heading">
          <h2 id="download-browser-heading">Browser</h2>
          <div className={styles.body}>
            <p>You can also use Hivra in your browser.</p>
            <ActionLinks items={[{ label: "Open Hivra", href: browserHref, kind: "primary" }]} />
          </div>
        </section>

        <section className={styles.section} aria-labelledby="download-where-heading">
          <h2 id="download-where-heading">Keep the work where it belongs</h2>
          <div className={styles.body}>
            <p>
              Your Hivra-hosted computers run remotely. Closing the app doesn&rsquo;t stop them.
              {paidSleep && " Computers with idle sleep enabled can sleep when idle. Open one again to wake it."}
              {" Individual agent workflows can still stop, fail or reach their own usage limits."}
            </p>
            <p>
              Need help installing or signing in? Reach us at <a href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.
            </p>
          </div>
        </section>
      </div>
    </main>
  );
}
