import Link from "next/link";
import { ArrowRight, Cloud, Download, Monitor, ShieldCheck } from "lucide-react";
import AgentsDeployedStat from "@/components/landing/AgentsDeployedStat";
import type { HeroDesktopDownload } from "@/lib/desktop/detect-platform";
import type { AgentsDeployedSnapshot } from "./agents-deployed-format";
import { AGENT_LAUNCH_HREF, HERO, publicLaunchHref } from "./content";
import HeroScene from "./HeroScene";
import styles from "./home.module.css";
import { glossify } from "@/components/gloss/glossify";

// One icon per HERO.proof line, in the same order. A missing entry renders the
// homepage as a 500 once it sits inside HomeMotion (the element is undefined).
const PROOF_ICONS = [Monitor, ShieldCheck, Cloud];

/**
 * The first screen. The headline, subhead and call to action are plain server
 * HTML with no entrance animation, so the H1 is the page's first contentful
 * and largest paint. Only decoration moves: the neon on "computer.", the rule
 * under the second line, and the machine on the right.
 *
 * `agentsDeployed` is the live count, read and cached on the server by the
 * page. Without it (the lookup failed, or the count is zero) no stat shows.
 */
export default function Hero({
  agentsDeployed,
  desktopDownload,
  isSignedIn = false,
}: {
  agentsDeployed?: AgentsDeployedSnapshot | null;
  desktopDownload?: HeroDesktopDownload | null;
  isSignedIn?: boolean;
}) {
  return (
    <section className={styles.hero} aria-labelledby="home-title">
      <div className={styles.heroBackdrop} aria-hidden="true" />
      <div className={styles.heroGrid}>
        <div className={styles.heroCopy}>
          <h1 id="home-title" className={styles.heroTitle}>
            {`${HERO.titleLead} `}<em className={styles.heroWord}>{HERO.titleWord}</em>{" "}
            <span className={styles.heroTail}>{HERO.titleTail}</span>
          </h1>
          <p className={styles.heroSubhead}>{glossify(HERO.subhead)}</p>
          <div className={styles.heroActions}>
            <Link id="hero-primary-cta" href={publicLaunchHref(AGENT_LAUNCH_HREF, isSignedIn)} className={styles.primaryCta} data-cta="hero-primary">
              <span>{HERO.primary}</span>
              <ArrowRight size={18} aria-hidden="true" />
            </Link>
            <a href={HERO.secondaryHref} className={styles.textCta} data-cta="hero-secondary">
              {HERO.secondary}
              <ArrowRight size={16} aria-hidden="true" />
            </a>
          </div>
          <ul className={styles.heroProof} aria-label="What you get">
            {HERO.proof.map((point, index) => {
              const Icon = PROOF_ICONS[index];
              return (
                <li key={point}>
                  <Icon size={14} aria-hidden="true" />
                  <span>{glossify(point)}</span>
                </li>
              );
            })}
          </ul>
          {desktopDownload ? (
            <div className={styles.heroDownload}>
              {desktopDownload.external ? (
                <a
                  href={desktopDownload.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={styles.heroDownloadLink}
                  data-cta="hero-desktop-download"
                >
                  <Download size={15} aria-hidden="true" />
                  <span>{desktopDownload.label}</span>
                </a>
              ) : (
                <a
                  href={desktopDownload.href}
                  className={styles.heroDownloadLink}
                  data-cta="hero-desktop-download"
                >
                  <Download size={15} aria-hidden="true" />
                  <span>{desktopDownload.label}</span>
                </a>
              )}
              <a href={desktopDownload.secondaryHref} className={styles.heroDownloadAll}>
                {desktopDownload.secondaryLabel}
              </a>
            </div>
          ) : null}
          {agentsDeployed ? (
            <div className={styles.heroStat}>
              <AgentsDeployedStat total={agentsDeployed.total} asOf={agentsDeployed.asOf} />
            </div>
          ) : null}
        </div>
        <HeroScene />
      </div>
    </section>
  );
}
