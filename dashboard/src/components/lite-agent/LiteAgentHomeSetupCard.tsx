"use client";

import { useState } from "react";
import styles from "./LiteAgentApp.module.css";

interface LiteAgentHomeSetupCardProps {
  unixCommand: string;
  windowsCommand: string | null;
  copiedCommand: boolean;
  onCopy: (command: string) => void;
}

export function LiteAgentHomeSetupCard({
  unixCommand,
  windowsCommand,
  copiedCommand,
  onCopy,
}: LiteAgentHomeSetupCardProps) {
  const [installOs, setInstallOs] = useState<"unix" | "windows">("unix");
  const activeCommand = installOs === "windows" && windowsCommand ? windowsCommand : unixCommand;

  return (
    <div className={styles.detailSection}>
      {windowsCommand && (
        <div className={styles.actionRow} role="group" aria-label="Setup platform">
          <button
            type="button"
            className={styles.secondaryPill}
            aria-pressed={installOs === "unix"}
            onClick={() => setInstallOs("unix")}
          >
            macOS / Linux
          </button>
          <button
            type="button"
            className={styles.secondaryPill}
            aria-pressed={installOs === "windows"}
            onClick={() => setInstallOs("windows")}
          >
            Windows (PowerShell)
          </button>
        </div>
      )}
      <code className={styles.codeBox}>{activeCommand}</code>
      <button type="button" className={styles.secondaryPill} onClick={() => onCopy(activeCommand)}>
        {copiedCommand ? "Copied" : "Copy setup command"}
      </button>
    </div>
  );
}
