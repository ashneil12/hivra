import Link from "next/link";
import { ArrowRight, ChevronDown, Terminal } from "lucide-react";
import { TOOLBOX, type ToolboxCapability } from "./content";
import styles from "./home.module.css";

function CapabilityCard({ item }: { item: ToolboxCapability }) {
  return (
    <article className={styles.toolboxCard}>
      <div className={styles.toolboxTop}>
        <span className={styles.toolboxTag}>{item.tag}</span>
        <code className={styles.toolboxCmd}>{item.command}</code>
      </div>
      <h3>{item.title}</h3>
      <p>{item.body}</p>
    </article>
  );
}

/** Built-in capabilities overview. Plain server HTML, nothing hidden behind motion. */
export default function Toolbox() {
  return (
    <section id="toolbox" className={styles.toolbox} aria-labelledby="toolbox-heading">
      <header className={styles.sectionHead}>
        <h2 id="toolbox-heading" className={styles.sectionTitle}>
          {TOOLBOX.title} <em>{TOOLBOX.titleTail}</em>
        </h2>
        <p className={styles.sectionIntro}>{TOOLBOX.intro}</p>
      </header>

      <div className={styles.toolboxGrid}>
        {TOOLBOX.items.map(item => (
          <CapabilityCard key={item.id} item={item} />
        ))}
      </div>

      <details className={styles.toolboxMore}>
        <summary className={styles.toolboxMoreSummary}>
          <span>{TOOLBOX.moreSummary}</span>
          <ChevronDown size={16} aria-hidden="true" />
        </summary>
        <div className={styles.toolboxGrid}>
          {TOOLBOX.moreItems.map(item => (
            <CapabilityCard key={item.id} item={item} />
          ))}
        </div>
      </details>

      <div className={styles.toolboxBar}>
        <div className={styles.toolboxInstallGroup}>
          <div className={styles.toolboxInstall}>
            <Terminal size={15} aria-hidden="true" />
            <code>{TOOLBOX.installCommand}</code>
          </div>
          <p className={styles.toolboxInstallNote}>{TOOLBOX.installNote}</p>
        </div>
        <div className={styles.toolboxLinks}>
          <Link href={TOOLBOX.sandboxesHref} className={styles.textCta}>
            {TOOLBOX.sandboxesLabel}
            <ArrowRight size={16} aria-hidden="true" />
          </Link>
          <a href={TOOLBOX.guideHref} className={styles.textCta}>
            {TOOLBOX.guideLabel}
            <ArrowRight size={16} aria-hidden="true" />
          </a>
        </div>
      </div>
    </section>
  );
}
