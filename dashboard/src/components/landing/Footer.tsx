import Link from "next/link";
import { ArrowUpRight } from "lucide-react";
import { getDesktopDownloads, getPublishedDesktopPlatforms, PUBLIC_PROJECT_LINKS } from "@/lib/public-project-links";
import PublicLink, { LITEPAPER_HREF } from "../public-site/PublicLink";
import { SHOW_FOUNDER_SECTION } from "./home/content";
import styles from "../public-site/public-site.module.css";

const COLUMNS = [
  { title: "Product", links: [
    { label: "Agents", href: "/agents" },
    { label: "Computers", href: "/#computers" },
    { label: "Linux sandboxes", href: "/sandboxes" },
    { label: "Hosting & self-hosting", href: "/#hosting" },
    { label: "Pricing", href: "/pricing" },
    { label: "Roadmap", href: "/roadmap" },
    { label: "Changelog", href: "/changelog" },
    { label: "This week", href: "/week" },
    { label: "Status", href: "/status" },
  ] },
  { title: "Explore", links: [
    { label: "GitHub", href: "https://github.com/ashneil12/hivra" },
    { label: "X (@HivraOS)", href: PUBLIC_PROJECT_LINKS.x },
    { label: "Litepaper", href: LITEPAPER_HREF, tokenSurface: true },
    { label: "Docs", href: "/docs" },
    { label: "Blog", href: "/blog" },
    { label: "Free tools", href: "/tools" },
    { label: "Download for Mac", href: "/download" },
    { label: "Ecosystem", href: "/ecosystem" },
    { label: "Token", href: "/token", tokenSurface: true },
  ] },
  { title: "Company", links: [
    { label: "About", href: "/about" },
    ...(SHOW_FOUNDER_SECTION ? [{ label: "Why I’m building Hivra", href: "/why-hivra" }] : []),
    { label: "Stats", href: "/stats" },
    { label: "Contact", href: "mailto:info@hivra.cloud" },
    { label: "Security", href: "/security" },
    { label: "Terms", href: "/terms" },
    { label: "Privacy", href: "/privacy" },
  ] },
];

export default function Footer({ tokenSurfaces = false, freePlanClosed = false }: { tokenSurfaces?: boolean; freePlanClosed?: boolean } = {}) {
  const downloads = getDesktopDownloads();
  const published = getPublishedDesktopPlatforms(downloads);
  const macOnly = published.length === 1 && published[0] === "macos";
  return (
    <footer className={styles.footer} data-public-footer>
      <div className={`${styles.footerTop} ${styles.footerCompact}`}>
        <div className={styles.footerInvitation}>
          <p>Hivra. A computer of its own for every agent.</p>
          <span className={styles.footerStart}>Run agents with Hivra Cloud or on supported infrastructure you control.</span>
          <PublicLink href="/sign-up" className={styles.footerStartLink}>{freePlanClosed ? "Sign up" : "Sign up free"}<ArrowUpRight size={13} strokeWidth={1.5} aria-hidden="true" /></PublicLink>
        </div>
        <div className={styles.footerColumns}>
          {COLUMNS.map((column) => ({ ...column, links: column.links.filter((link) => tokenSurfaces || !("tokenSurface" in link)) })).map((column) => (
            <nav key={column.title} aria-label={column.title}>
              <h2>{column.title}</h2>
              {column.links.map(({ label, href }) => {
                let destination: string | null = href;
                let linkLabel = label;
                if (href === "/download") {
                  if (published.length === 0) return null;
                  if (macOnly) {
                    destination = downloads.macos.href;
                    linkLabel = "Download for Mac";
                  } else {
                    destination = "/download";
                    linkLabel = "Download desktop app";
                  }
                }
                if (!destination) return null;
                const external = destination.startsWith("https://");
                return (
                  <PublicLink key={href} href={destination} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
                    {linkLabel}{external && <ArrowUpRight size={13} strokeWidth={1.5} aria-hidden="true" />}
                  </PublicLink>
                );
              })}
            </nav>
          ))}
        </div>
      </div>
      <Link href="/" className={styles.footerWordmark} aria-label="Hivra, back to homepage">Hivra<span aria-hidden="true">.</span></Link>
      <div className={styles.footerBottom}>
        <p>Powered by Hivra</p>
        {tokenSurfaces ? <Link href="/why-hivra/evolution">Formerly HermesOS<ArrowUpRight size={13} strokeWidth={1.5} aria-hidden="true" /></Link> : <p>Formerly HermesOS</p>}
        <p>© Hivra</p>
      </div>
    </footer>
  );
}
