import { AppWindow, ArrowRight, Command, Download, Laptop } from "lucide-react";
import { WindowsUnsignedNotice } from "@/components/desktop/WindowsUnsignedNotice";
import { orderDesktopPlatforms, resolveRecommendedDesktopPlatform } from "@/lib/desktop/detect-platform";
import { getDesktopDownloads, PUBLIC_PROJECT_LINKS, type DesktopDownloads, type DesktopPlatform } from "@/lib/public-project-links";
import styles from "./downloads.module.css";

const PLATFORM_META: Record<DesktopPlatform, { name: string; downloadName: string; icon: typeof Command }> = {
  macos: { name: "macOS", downloadName: "Mac", icon: Command },
  windows: { name: "Windows", downloadName: "Windows", icon: AppWindow },
  linux: { name: "Linux", downloadName: "Linux", icon: Laptop },
};

export default function DownloadsSection({
  downloads = getDesktopDownloads(),
  headingLevel = 2,
  detectedPlatform = null,
}: {
  downloads?: DesktopDownloads;
  headingLevel?: 1 | 2;
  detectedPlatform?: DesktopPlatform | null;
}) {
  const Heading = headingLevel === 1 ? "h1" : "h2";
  const recommended = resolveRecommendedDesktopPlatform(downloads, detectedPlatform);
  const orderedPlatforms = orderDesktopPlatforms(recommended);
  const hasRelease = orderedPlatforms.some((platform) => downloads[platform].status === "published");

  return <section id="downloads" className={styles.section} aria-labelledby="downloads-heading">
    <div className={styles.intro}>
      <span className={styles.eyebrow}>Desktop apps</span>
      <Heading id="downloads-heading">Hivra on<br /><em>your desktop.</em></Heading>
      <p>{hasRelease ? "Choose the app for your computer, or open Hivra in your browser." : "Desktop downloads are on the way. You can use Hivra in your browser today."}</p>
      <a className={styles.browserLink} href={PUBLIC_PROJECT_LINKS.browser} data-cta="downloads-browser">Open Hivra in your browser<ArrowRight size={17} aria-hidden="true" /></a>
    </div>
    <div className={styles.downloads}>
      {orderedPlatforms.map((id) => {
        const { name, downloadName, icon: Icon } = PLATFORM_META[id];
        const release = downloads[id];
        const isRecommended = id === recommended;
        return <article key={id} className={styles.platform} data-recommended={isRecommended ? "true" : undefined}>
          <div className={styles.platformHeading}>
            <Icon size={29} strokeWidth={1.4} aria-hidden="true" />
            <h3>For {name}</h3>
            {isRecommended ? <span className={styles.recommended}>Recommended for this computer</span> : null}
          </div>
          <p id={`download-${id}-status`}>{release.status === "published" ? release.label : "Public download coming soon."}</p>
          {release.status === "published"
            ? <div className={styles.downloadActions}>
                <a href={release.href} target="_blank" rel="noopener noreferrer" aria-describedby={`download-${id}-status`} className={styles.downloadButton} data-cta={`download-${id}`}>{release.actionLabel ?? `Download for ${downloadName}`}<Download size={17} aria-hidden="true" /></a>
                {release.alternates?.map((alternate) => (
                  <a key={alternate.href} href={alternate.href} target="_blank" rel="noopener noreferrer" aria-describedby={`download-${id}-status`} className={styles.downloadButton} data-cta={`download-${id}-alt`}>{alternate.label}<Download size={17} aria-hidden="true" /></a>
                ))}
              </div>
            : <button type="button" disabled aria-describedby={`download-${id}-status`} className={styles.downloadButton}>Download for {name}<span>Coming soon</span></button>}
          {id === "windows" && release.status === "published"
            ? release.signed === true
              ? release.checksumsHref
                ? <p className={styles.checksums}><a href={release.checksumsHref} target="_blank" rel="noopener noreferrer">SHA-256 checksums</a></p>
                : null
              : <WindowsUnsignedNotice variant="landing" browserHref={PUBLIC_PROJECT_LINKS.browser} checksumsHref={release.checksumsHref} />
            : null}
        </article>;
      })}
    </div>
  </section>;
}
