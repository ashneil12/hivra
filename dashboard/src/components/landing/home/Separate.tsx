import { Check, X } from "lucide-react";
import { SEPARATE } from "./content";
import styles from "./home.module.css";

/** Why the agent gets its own computer, straight under the hero. Plain server HTML. */
export default function Separate() {
  const { laptop, hivra } = SEPARATE.comparison;
  return (
    <section id="separate" className={styles.steps} aria-labelledby="separate-heading">
      <div className={styles.separateGrid}>
        <div className={styles.separateCopy}>
          <header className={styles.sectionHead}>
            <h2 id="separate-heading" className={styles.sectionTitle}>
              {SEPARATE.title} <em>{SEPARATE.titleTail}</em>
            </h2>
          </header>
          {SEPARATE.paragraphs.map(text => <p key={text} className={styles.bodyText}>{text}</p>)}
        </div>
        <div className={styles.separateCompare} aria-label="Your laptop compared with a Hivra computer">
          <div className={`${styles.compareCard} ${styles.compareRisk}`}>
            <h3 className={styles.compareLabel}>{laptop.label}</h3>
            <ul className={styles.compareList}>
              {laptop.items.map(item => (
                <li key={item}>
                  <X size={15} aria-hidden="true" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
          <div className={`${styles.compareCard} ${styles.compareSafe}`}>
            <h3 className={styles.compareLabel}>{hivra.label}</h3>
            <ul className={styles.compareList}>
              {hivra.items.map(item => (
                <li key={item}>
                  <Check size={15} aria-hidden="true" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </div>
    </section>
  );
}
