import Link from "next/link";
import { ArrowRight, Check } from "lucide-react";
import { PRICING } from "./content";
import styles from "./home.module.css";
import { glossify } from "@/components/gloss/glossify";

/**
 * Three offers, hosted first: the two Hivra Cloud sizes, then your own server,
 * which has no Hivra hosting charge. Prices never animate and the section is
 * never hidden behind a scroll animation.
 */
export default function Pricing() {
  const { free, cloud, larger } = PRICING;
  return (
    <section id="pricing" className={styles.pricing} aria-labelledby="pricing-heading">
      <span id="hosting" className={styles.anchor} aria-hidden="true" />
      <header className={styles.sectionHead}>
        <h2 id="pricing-heading" className={styles.sectionTitle}>
          {PRICING.title} <em>{PRICING.titleTail}</em>
        </h2>
        {PRICING.lead.map(text => <p key={text} className={styles.bodyText}>{text}</p>)}
      </header>
      <div className={styles.priceGrid}>
        <article className={`${styles.priceCard} ${styles.priceCardFeatured}`} aria-labelledby="price-cloud">
          <div className={styles.priceHeader}>
            <h3 id="price-cloud" className={styles.priceName}>{cloud.name}</h3>
            <span className={styles.priceBadge}>{cloud.badge}</span>
          </div>
          <p className={styles.priceTagline}>{cloud.tagline}</p>
          <p className={styles.priceFigure}>
            <strong>{cloud.price}</strong>
            <span>{cloud.per}</span>
          </p>
          <p className={styles.priceSize}>{cloud.size}</p>
          {cloud.body.map(text => <p key={text} className={styles.priceBody}>{glossify(text)}</p>)}
          <ul className={styles.priceList}>
            {cloud.features.map(item => (
              <li key={item}>
                <Check size={14} aria-hidden="true" />
                <span>{glossify(item)}</span>
              </li>
            ))}
          </ul>
          <div className={styles.priceActions}>
            <a className={styles.primaryCta} href={cloud.href} data-cta="pricing-cloud">
              <span>{cloud.cta}</span>
              <ArrowRight size={18} aria-hidden="true" />
            </a>
          </div>
          <p className={styles.priceNote}>{cloud.note}</p>
        </article>
        <article className={styles.priceCard} aria-labelledby="price-larger">
          <div className={styles.priceHeader}>
            <h3 id="price-larger" className={styles.priceName}>{larger.name}</h3>
          </div>
          <p className={styles.priceTagline}>{larger.tagline}</p>
          <p className={styles.priceFigure}>
            <strong>{larger.price}</strong>
            <span>{larger.per}</span>
          </p>
          <p className={styles.priceSize}>{larger.size}</p>
          {larger.body.map(text => <p key={text} className={styles.priceBody}>{glossify(text)}</p>)}
          <ul className={styles.priceList}>
            {larger.features.map(item => (
              <li key={item}>
                <Check size={14} aria-hidden="true" />
                <span>{glossify(item)}</span>
              </li>
            ))}
          </ul>
          <div className={styles.priceActions}>
            <a className={styles.textCta} href={PRICING.largerCheckoutHref} data-cta="pricing-larger-checkout">
              <span>{larger.checkoutCta}</span>
              <ArrowRight size={16} aria-hidden="true" />
            </a>
            <Link className={styles.inlineLink} href={larger.href} data-cta="pricing-larger">
              {larger.cta}
              <ArrowRight size={15} aria-hidden="true" />
            </Link>
          </div>
          <p className={styles.priceNote}>{larger.note}</p>
        </article>
        <article id="own-server" className={styles.priceCard} aria-labelledby="price-free">
          <div className={styles.priceHeader}>
            <h3 id="price-free" className={styles.priceName}>{free.name}</h3>
          </div>
          <p className={styles.priceTagline}>{free.tagline}</p>
          {free.body.map(text => <p key={text} className={styles.priceBody}>{glossify(text)}</p>)}
          <ul className={styles.priceList}>
            {free.features.map(item => (
              <li key={item}>
                <Check size={14} aria-hidden="true" />
                <span>{glossify(item)}</span>
              </li>
            ))}
          </ul>
          <div className={styles.priceActions}>
            <a className={styles.textCta} href={free.href} data-cta="pricing-free">
              {free.cta}
              <ArrowRight size={16} aria-hidden="true" />
            </a>
          </div>
        </article>
      </div>
      <div className={styles.priceFooterLinks}>
        <Link href={PRICING.comparePlansHref} className={styles.inlineLink} data-cta="pricing-full">
          {PRICING.comparePlansLabel}
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
        <Link href={PRICING.calculatorHref} className={styles.inlineLink} data-cta="pricing-calculator">
          {PRICING.calculatorLabel}
          <ArrowRight size={15} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
}
