"use client";

// "Cite this" for a tool page: a ready sentence and an HTML snippet, each with a
// copy button. The anchor in the snippet is the brand name only (see
// lib/tools/cite.ts).

import styles from "@/app/tools/tools.module.css";
import { trackToolCite } from "@/lib/tools/tool-analytics";
import CopyButton from "./CopyButton";

export default function CiteBlock({ sentence, html, slug }: { sentence: string; html: string; slug?: string }) {
  return (
    <div className={styles.cite} data-testid="cite-block">
      <div className={styles.headWrap}>
        <span className={styles.panelTitle} style={{ margin: 0 }}>
          Cite this page
        </span>
        <span className={styles.citeActions}>
          <CopyButton
            text={sentence}
            label="Copy citation"
            onCopied={slug ? () => trackToolCite(slug, "text") : undefined}
          />
          <CopyButton
            text={html}
            label="Copy HTML"
            ariaLabel="Copy HTML (the citation as a link)"
            onCopied={slug ? () => trackToolCite(slug, "html") : undefined}
          />
        </span>
      </div>
      <p className={styles.citeText}>{sentence}</p>
      <pre className={[styles.pre, styles.preWrap].join(" ")}>{html}</pre>
    </div>
  );
}
