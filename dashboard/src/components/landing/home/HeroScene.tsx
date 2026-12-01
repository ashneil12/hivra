"use client";

import { useRef, useState } from "react";
import { m } from "framer-motion";
import { Globe, LaptopMinimal, RotateCcw, Server, Smartphone, SquareTerminal } from "lucide-react";
import { EASE_OUT, useMotionPref, usePageVisible, useTypedLines, useVisible } from "./motion";
import styles from "./home.module.css";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { planSizeParts } from "@/lib/blog/plan-facts";

const ENTRY_SIZE = planSizeParts("entry");

type PreviewId = "claude-code" | "hermes" | "codex";

interface PreviewPreset {
  id: PreviewId;
  label: string;
  host: string;
  lines: readonly string[];
}

/**
 * Interactive illustration presets, not live recordings. Each reads top to
 * bottom as one story: your laptop closes, the agent stays on its own
 * computer, and you can open it from anywhere.
 */
const PREVIEWS: readonly PreviewPreset[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    host: "claude-01",
    lines: [
      "> ship the settings page",
      "● Read app/settings/page.tsx",
      "● Edit app/settings/page.tsx",
      "● Run npm test",
      "└ all tests passed",
      "● Open the preview",
    ],
  },
  {
    id: "hermes",
    label: "Hermes",
    host: "hermes-01",
    lines: [
      "hermes › compare top 5 cloud hosts",
      "● Fetching pricing pages",
      "● Writing notes/comparison.md",
      "● Scheduling daily check",
      "└ saved and queued",
      "● Ready in browser",
    ],
  },
  {
    id: "codex",
    label: "Codex",
    host: "codex-01",
    lines: [
      "› add rate limiting to /api/chat",
      "• Inspecting middleware/auth.ts",
      "• Writing middleware/limit.ts",
      "• Running jest --runInBand",
      "└ 14 tests passed",
      "• Ready for review",
    ],
  },
] as const;

/** The laptop shows as closed once the agent is a couple of steps in. */
const CLOSE_AFTER_LINE = 3;

const PLACES = [
  { icon: Globe, label: "Browser" },
  { icon: Smartphone, label: "Phone" },
  { icon: SquareTerminal, label: "Terminal" },
] as const;

function lineKind(line: string) {
  if (line.startsWith(">") || line.startsWith("›") || line.startsWith("hermes ›")) return styles.lineUser;
  if (line.startsWith("└")) return styles.lineResult;
  return styles.lineTool;
}

function PreviewFlow({
  preset,
  running,
}: {
  preset: PreviewPreset;
  running: boolean;
}) {
  const { off } = useMotionPref();
  const typing = useTypedLines(preset.lines, running, { cps: 56, pause: 380, startDelay: 350 });
  const laptopClosed = off || typing.finished || typing.done >= CLOSE_AFTER_LINE;

  // With motion off everything is simply there; `animate` always says where to end up.
  const enter = (delay: number) => ({
    initial: { opacity: 0, y: 18 },
    animate: { opacity: 1, y: 0 },
    transition: off ? { duration: 0 } : { duration: 0.85, delay, ease: EASE_OUT },
  });

  return (
    <>
      <m.div className={styles.flowLaptop} data-closed={laptopClosed ? "" : undefined} aria-hidden="true" {...enter(0.08)}>
          <LaptopMinimal size={16} />
          <span>Your laptop</span>
          <span className={styles.flowState}>
            <i />
            {laptopClosed ? "Closed" : "Open"}
          </span>
        </m.div>

        <span className={styles.flowLink} data-live={!off && laptopClosed ? "" : undefined} aria-hidden="true" />

        <m.div className={styles.win} {...enter(0.2)}>
          <div className={styles.winBar}>
            <span className={styles.winDots} aria-hidden="true"><i /><i /><i /></span>
            <b>{preset.label}</b>
            <span className={styles.winHost}>{preset.host}</span>
            <span className={styles.winChip}><i aria-hidden="true" />Running</span>
          </div>
          <div className={styles.winSpec}>
            <Server size={13} aria-hidden="true" />
            <span>Your agent&apos;s own computer</span>
            <span className={styles.winSpecSize}>Ubuntu · {ENTRY_SIZE.cpu} · {ENTRY_SIZE.ram}</span>
          </div>
          <div className={styles.winBody} aria-hidden="true">
            {preset.lines.map((line, index) => {
              const text = index < typing.done ? line : index === typing.done ? typing.partial : "";
              if (!text && index > typing.done) return <p key={line} className={styles.lineEmpty} />;
              return (
                <p key={line} className={lineKind(line)}>
                  {text}
                  {index === typing.done && !typing.finished ? <span className={styles.caret} /> : null}
                </p>
              );
            })}
            <p className={styles.lineWorking} data-shown={typing.finished ? "" : undefined}>
              <ThinkingOrb state="working" size={20} theme="dark" />
              Working
            </p>
          </div>
        </m.div>

        <span className={styles.flowLink} aria-hidden="true" />

        <m.div className={styles.flowAnywhere} aria-hidden="true" {...enter(0.32)}>
          <span className={styles.flowAnywhereTitle}>Access it from anywhere</span>
          <span className={styles.flowPlaces}>
            {PLACES.map(({ icon: Icon, label }) => (
              <span key={label}>
                <Icon size={13} />
                {label}
              </span>
            ))}
          </span>
        </m.div>
      <div className={styles.sceneMeta}>
        <span>Illustration</span>
        {!off ? (
          <button type="button" onClick={typing.restart} disabled={!typing.finished} aria-label="Replay the illustration">
            <RotateCcw size={12} aria-hidden="true" />
            Replay
          </button>
        ) : null}
      </div>
    </>
  );
}

export default function HeroScene() {
  const ref = useRef<HTMLDivElement>(null);
  const visible = useVisible(ref, { amount: 0.2 });
  const pageShown = usePageVisible();
  const [active, setActive] = useState<PreviewId>("claude-code");
  const preset = PREVIEWS.find((item) => item.id === active) ?? PREVIEWS[0];

  return (
    <div ref={ref} className={styles.scene}>
      <div className={styles.sceneBackdrop} aria-hidden="true">
        <span className={styles.sceneGlow} />
      </div>
      <div className={styles.flow}>
        <div className={styles.sceneSwitcher} role="group" aria-label="Preview an agent">
          {PREVIEWS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={active === item.id}
              onClick={() => setActive(item.id)}
              data-cta={`hero-preview-${item.id}`}
            >
              <i aria-hidden="true" />
              {item.label}
            </button>
          ))}
        </div>
        <PreviewFlow
          key={preset.id}
          preset={preset}
          running={visible && pageShown}
        />
      </div>
    </div>
  );
}
