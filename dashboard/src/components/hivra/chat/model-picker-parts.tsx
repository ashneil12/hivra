"use client";

import { useState, type CSSProperties, type ReactNode } from "react";
import { Sparkles, Terminal } from "lucide-react";
import { effortLabel, isEffortLevel, type EffortLevel } from "@/lib/hivra/agent-models";
import type { ModelSetting } from "./modelSource";
import type { EffortUpdateState } from "./useBoxChatControls";
import styles from "./ModelPicker.module.css";

export type EffortUpdate = { state: EffortUpdateState; message: string | null; available: boolean };
export const NO_UPDATE: EffortUpdate = { state: "idle", message: null, available: false };

export type EffortProps = {
  effortLevels: readonly EffortLevel[];
  effort: EffortLevel | null;
  onEffortChange: (level: EffortLevel | null) => void;
  effortReady?: boolean;
  effortUpdate?: EffortUpdate;
  onEffortUpdate?: () => void;
};

export type MenuEntry = { kind: "setting"; setting: ModelSetting } | { kind: "model" };
export type Submenu = { kind: "setting"; setting: ModelSetting } | { kind: "models" };
export type Tab = "favorites" | "agent";

const EFFORT_TILE_COLUMNS = 32;
const EFFORT_TILE_ROWS = 5;

export function effortTileTone(setting: ModelSetting, value: string): "strong" | "max" | undefined {
  if (setting.id !== "effort") return undefined;
  return value === "max" ? "max" : value === "xhigh" ? "strong" : undefined;
}

export function EffortTileShimmer() {
  return (
    <span className={styles.effortTiles} aria-hidden="true">
      {Array.from({ length: EFFORT_TILE_COLUMNS * EFFORT_TILE_ROWS }, (_, index) => {
        const column = index % EFFORT_TILE_COLUMNS;
        const row = Math.floor(index / EFFORT_TILE_COLUMNS);
        const centerColumn = (EFFORT_TILE_COLUMNS - 1) / 2;
        const centerRow = (EFFORT_TILE_ROWS - 1) / 2;
        const distance = Math.hypot((column - centerColumn) / centerColumn, (row - centerRow) / centerRow);
        const filled = (index * 73 + index * index * 19 + 23) % 101 < 65;
        return (
          <span
            key={index}
            className={`${styles.effortTile} ${filled ? styles.effortTileFilled : ""}`}
            style={{ "--tile-distance": distance } as CSSProperties}
          />
        );
      })}
    </span>
  );
}

export function isSameSubmenu(current: Submenu | null, entry: MenuEntry): boolean {
  if (!current) return false;
  if (entry.kind === "model") return current.kind === "models";
  return current.kind === "setting" && current.setting.id === entry.setting.id;
}

export function settingValueLabel(setting: ModelSetting): string {
  return setting.options.find((option) => option.value === setting.value)?.label ?? setting.value;
}

export function effortText(effort: EffortLevel | null): string | null {
  return effort ? effortLabel(effort) : null;
}

export function levelOf(value: string): EffortLevel | null {
  return isEffortLevel(value) ? value : null;
}

export function useEffortPick({
  effortReady = true,
  effortUpdate = NO_UPDATE,
  onEffortChange,
}: Pick<EffortProps, "effortReady" | "effortUpdate" | "onEffortChange">) {
  const [noteOpen, setNoteOpen] = useState(false);
  const pick = (value: string): boolean => {
    const level = levelOf(value);
    onEffortChange(level);
    if (effortReady || level === null || effortUpdate.state === "checking") return true;
    setNoteOpen(true);
    return false;
  };
  return { noteOpen, pick, closeNote: () => setNoteOpen(false) };
}

export function CliIcon({ cliKind, size = 14 }: { cliKind: string; size?: number }) {
  return cliKind === "codex" ? (
    <Terminal size={size} strokeWidth={1.75} aria-hidden />
  ) : (
    <Sparkles size={size} strokeWidth={1.75} aria-hidden />
  );
}

export function ProviderTab({
  title,
  selected,
  onSelect,
  children,
}: {
  title: string;
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      title={title}
      aria-label={title}
      aria-selected={selected}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={selected ? undefined : onSelect}
      onClick={onSelect}
      className={`${styles.tab} ${selected ? styles.tabOn : ""}`}
    >
      {children}
    </button>
  );
}
