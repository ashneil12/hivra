"use client";

import { useEffect, useRef, useState } from "react";
import styles from "./secondary-site.module.css";

/** Matches the single-column breakpoint in secondary-site.module.css. */
const WIDE_LAYOUT_QUERY = "(min-width: 701px)";

export default function ArticleNavigation({ items }: { items: { id: string; label: string }[] }) {
  const [active, setActive] = useState(items[0]?.id ?? "");
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Server HTML ships the contents open for the wide sticky column; single-column CSS hides
    // the list until this runs, so phones start collapsed without painting it above the article.
    const details = detailsRef.current;
    if (!details) return;
    if (!window.matchMedia(WIDE_LAYOUT_QUERY).matches) details.open = false;
    details.dataset.tocReady = "";
  }, []);
  useEffect(() => {
    let rafId = 0;
    const updateProgress = () => {
      rafId = 0;
      const el = progressRef.current;
      if (!el) return;
      const maxScroll = document.documentElement.scrollHeight - window.innerHeight;
      const progress = maxScroll > 0 ? Math.min(1, Math.max(0, window.scrollY / maxScroll)) : 0;
      el.style.transform = `scaleX(${progress})`;
    };
    const onScroll = () => {
      if (rafId === 0) rafId = window.requestAnimationFrame(updateProgress);
    };
    updateProgress();
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
    };
  }, []);
  useEffect(() => {
    if (!("IntersectionObserver" in window)) return;
    const observer = new IntersectionObserver((entries) => {
      const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      if (visible[0]) setActive(visible[0].target.id);
    }, { rootMargin: "-15% 0px -55% 0px" });
    items.forEach(({ id }) => { const element = document.getElementById(id); if (element) observer.observe(element); });
    return () => observer.disconnect();
  }, [items]);
  return <>
    <div ref={progressRef} className={styles.readingProgress} style={{ transform: "scaleX(0)" }} aria-hidden="true" />
    <aside className={styles.contents}><details ref={detailsRef} open><summary>In this article</summary><nav aria-label="Article sections">{items.map(({ id, label }, index) => <a key={id} href={`#${id}`} aria-current={active === id ? "location" : undefined}><span>{String(index + 1).padStart(2, "0")}</span>{label}</a>)}</nav></details></aside>
  </>;
}
