import Link from "next/link";
import { ArrowRight } from "lucide-react";
import { AGENT_LAUNCH_HREF, STEPS, publicLaunchHref } from "./content";
import styles from "./home.module.css";
import { glossify } from "@/components/gloss/glossify";

/** Sign-up to a working agent in four steps. Plain server HTML, nothing hidden behind motion. */
export default function Steps({ isSignedIn = false }: { isSignedIn?: boolean }) {
  return (
    <section id="how" className={styles.steps} aria-labelledby="steps-heading">
      <header className={styles.sectionHead}>
        <h2 id="steps-heading" className={styles.sectionTitle}>
          {STEPS.title} <em>{STEPS.titleTail}</em>
        </h2>
      </header>
      <ol className={styles.stepList}>
        {STEPS.steps.map(step => (
          <li key={step.n} className={styles.step}>
            <span className={styles.stepNumber} aria-hidden="true">{step.n}</span>
            <h3>{step.title}</h3>
            <p>{glossify(step.body)}</p>
          </li>
        ))}
      </ol>
      <div className={styles.sectionActions}>
        <Link href={publicLaunchHref(AGENT_LAUNCH_HREF, isSignedIn)} className={styles.primaryCta} data-cta="steps-primary">
          <span>{STEPS.cta}</span>
          <ArrowRight size={18} aria-hidden="true" />
        </Link>
        <a href={STEPS.secondaryHref} className={styles.textCta} data-cta="steps-pricing">
          {STEPS.secondaryCta}
          <ArrowRight size={16} aria-hidden="true" />
        </a>
      </div>
    </section>
  );
}
