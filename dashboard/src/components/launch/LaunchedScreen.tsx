"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { ArrowRight, Check } from "lucide-react";
import Link from "@/components/ui/NavigationLink";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { useImpactOnValueTransition } from "@/components/ui/tactile";
import { useInterval } from "@/hooks/primitives";
import styles from "./LaunchJourney.module.css";

function elapsedSince(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function SentAgo({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), 1000);
  return <>{elapsedSince(since, now)}</>;
}

export type LaunchedScreenProps = {
  name: string;
  href: string;
  readiness: { ready: boolean; checking: boolean; recheck: () => void; failed?: boolean };
  readyLabel: string;
  extraLink?: { href: string; label: string };
  onLeave: () => void;
  onStartNew: () => void;
};

export function LaunchedScreen({
  name,
  href,
  readiness,
  readyLabel,
  extraLink,
  onLeave,
  onStartNew,
}: LaunchedScreenProps) {
  const router = useRouter();
  const { ready, checking, recheck, failed } = readiness;
  const [startedAt] = useState(() => Date.now());
  useEffect(() => {
    router.prefetch?.(href);
  }, [router, href]);
  const { active: readyImpactActive, className: readyImpactClass } = useImpactOnValueTransition(
    ready,
    (prev, next) => !prev && next,
    "ok",
  );

  if (failed) {
    return (
      <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-accepted-heading" aria-live="polite">
        <span className={styles.eyebrow}>Didn&apos;t start</span>
        <h1 id="launch-accepted-heading">{name} couldn&apos;t start.</h1>
        <p>Something went wrong while setting up its computer. Open it to see what happened and remove it, then try again.</p>
        <Link className={styles.secondaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
          Open {name}
        </Link>
        <button type="button" className={styles.outcomeLink} onClick={onStartNew}>Launch something else</button>
      </section>
    );
  }

  return (
    <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-accepted-heading" aria-live="polite">
      <span
        className={[styles.successIcon, readyImpactClass].filter(Boolean).join(" ")}
        data-testid="launch-success-icon"
        data-impact={readyImpactActive ? "ok" : undefined}
      >
        <Check size={24} aria-hidden />
      </span>
      <span className={styles.eyebrow}>{ready ? "Ready" : "Setting up"}</span>
      <h1 id="launch-accepted-heading">{ready ? "Your agent's computer is ready." : `${name} is setting up.`}</h1>
      <p>{ready
        ? "Open your agent and start working. You can return to the same computer from your browser whenever it's running."
        : "Setting up your computer and starting the app. You can safely close this tab, and we'll email you the moment it's live and ready to open."}</p>
      {ready ? (
        <>
          <Link className={styles.primaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
            {readyLabel} <ArrowRight size={15} aria-hidden />
          </Link>
          {extraLink ? <Link className={styles.outcomeLink} href={extraLink.href} onClick={onLeave}>{extraLink.label}</Link> : null}
        </>
      ) : (
        <>
          {checking ? (
            <p className={styles.observed} role="status">
              <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0, verticalAlign: "middle" }}>
                <ThinkingOrb state="connecting" size={20} />
              </span>{" "}
              Checking whether you can open your agent (<SentAgo since={startedAt} />)
            </p>
          ) : (
            <p className={styles.observed} role="status">
              Hivra couldn&apos;t confirm that your agent was ready to open and has stopped checking.{" "}
              <button type="button" className={styles.outcomeLink} onClick={recheck}>Check again</button>
            </p>
          )}
          <Link className={styles.secondaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
            Open {name} now
          </Link>
        </>
      )}
      <button type="button" className={styles.outcomeLink} onClick={onStartNew}>Launch something else</button>
    </section>
  );
}
