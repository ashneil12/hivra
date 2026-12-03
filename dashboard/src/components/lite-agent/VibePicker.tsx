"use client";

import { useId, useRef } from "react";
import { Check } from "lucide-react";

import { AGENT_VIBE_OPTIONS, type AgentVibe } from "@/lib/lite-agents/vibes";
import styles from "./LiteAgentApp.module.css";

export function VibePicker({
  value,
  hint,
  disabled = false,
  onChange,
}: {
  value: AgentVibe;
  hint: string;
  disabled?: boolean;
  onChange: (next: AgentVibe) => void;
}) {
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const hintId = `${baseId}-hint`;
  const btnRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const handleKeyDown = (index: number, event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    let delta = 0;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") delta = 1;
    else if (event.key === "ArrowLeft" || event.key === "ArrowUp") delta = -1;
    else return;
    event.preventDefault();
    const nextIdx = (index + delta + AGENT_VIBE_OPTIONS.length) % AGENT_VIBE_OPTIONS.length;
    const nextOption = AGENT_VIBE_OPTIONS[nextIdx];
    btnRefs.current[nextIdx]?.focus();
    if (nextOption && nextOption.id !== value) {
      onChange(nextOption.id);
    }
  };

  return (
    <div className={styles.vibeFieldset}>
      <span id={labelId} className={styles.vibeLegend}>
        Personality vibe
      </span>
      <p id={hintId} className={styles.vibeHint}>
        {hint}
      </p>
      <div
        className={styles.vibeGrid}
        role="radiogroup"
        aria-labelledby={labelId}
        aria-describedby={hintId}
      >
        {AGENT_VIBE_OPTIONS.map((option, index) => {
          const selected = value === option.id;
          const hasMatch = AGENT_VIBE_OPTIONS.some((o) => o.id === value);
          const optLabelId = `${baseId}-opt-${option.id}-label`;
          const optDescId = `${baseId}-opt-${option.id}-desc`;
          return (
            <button
              key={option.id}
              ref={(el) => {
                btnRefs.current[index] = el;
              }}
              type="button"
              role="radio"
              aria-checked={selected}
              aria-disabled={disabled || undefined}
              aria-labelledby={optLabelId}
              aria-describedby={optDescId}
              tabIndex={selected || (!hasMatch && index === 0) ? 0 : -1}
              data-selected={selected ? "true" : "false"}
              className={styles.vibeCard}
              onKeyDown={(e) => handleKeyDown(index, e)}
              onClick={() => {
                if (!disabled) onChange(option.id);
              }}
            >
              <span className={styles.vibeCardHead}>
                <strong id={optLabelId}>{option.label}</strong>
                {selected && <Check size={13} aria-hidden="true" />}
              </span>
              <span id={optDescId} className={styles.vibeCardDesc}>
                {option.summary}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
