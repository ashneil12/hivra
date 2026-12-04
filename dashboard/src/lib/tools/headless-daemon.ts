// Pure generator logic for /tools/headless-agent-daemon-builder.
//
// Generates a hardened wrapper script (explicit PATH, flock overlap guard,
// timeout, and hard turn or sandbox limits) plus a matching systemd timer,
// macOS launchd plist, or crontab schedule for unattended Claude Code or
// Codex CLI runs. Free-text workdir and prompt stay strictly in the browser.

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const HEADLESS_DAEMON_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Anthropic Claude Code headless and print mode docs",
      url: "https://docs.anthropic.com/en/docs/claude-code/cli-reference",
    },
    {
      label: "OpenAI Codex CLI exec and sandbox reference",
      url: "https://developers.openai.com/codex/cli/reference",
    },
    {
      label: "systemd.timer(5) manual page",
      url: "https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html",
    },
  ],
} as const;

export const DAEMON_AGENTS = ["claude-code", "codex"] as const;
export type DaemonAgent = (typeof DAEMON_AGENTS)[number];

export const DAEMON_SCHEDULERS = ["systemd", "cron", "launchd"] as const;
export type DaemonScheduler = (typeof DAEMON_SCHEDULERS)[number];

export const DAEMON_CADENCES = ["nightly", "weekdays", "every-6h", "hourly"] as const;
export type DaemonCadence = (typeof DAEMON_CADENCES)[number];

export const DAEMON_SAFETIES = ["workspace-only", "readonly", "isolated-bypass"] as const;
export type DaemonSafety = (typeof DAEMON_SAFETIES)[number];

export const DAEMON_AGENT_OPTIONS: readonly { value: DaemonAgent; label: string }[] = [
  { value: "claude-code", label: "Claude Code (claude -p)" },
  { value: "codex", label: "Codex CLI (codex exec)" },
];

export const DAEMON_SCHEDULER_OPTIONS: readonly { value: DaemonScheduler; label: string }[] = [
  { value: "systemd", label: "Linux systemd timer (recommended)" },
  { value: "cron", label: "Linux / macOS crontab" },
  { value: "launchd", label: "macOS launchd plist" },
];

export const DAEMON_CADENCE_OPTIONS: readonly { value: DaemonCadence; label: string }[] = [
  { value: "nightly", label: "Nightly at 03:00" },
  { value: "weekdays", label: "Weekdays at 07:00" },
  { value: "every-6h", label: "Every 6 hours" },
  { value: "hourly", label: "Every hour" },
];

export const DAEMON_SAFETY_OPTIONS: readonly { value: DaemonSafety; label: string }[] = [
  { value: "workspace-only", label: "Scoped workspace permissions + turn cap" },
  { value: "readonly", label: "Read-only audit (no file writes)" },
  { value: "isolated-bypass", label: "Full bypass inside isolated VM only" },
];

export interface HeadlessDaemonInput {
  agent: DaemonAgent;
  scheduler: DaemonScheduler;
  cadence: DaemonCadence;
  safety: DaemonSafety;
  maxTurns: number;
  useFlock: boolean;
}

export interface HeadlessDaemonCustom {
  workdir?: string;
  prompt?: string;
}

export const HEADLESS_DAEMON_DEFAULTS: HeadlessDaemonInput = {
  agent: "claude-code",
  scheduler: "systemd",
  cadence: "nightly",
  safety: "workspace-only",
  maxTurns: 25,
  useFlock: true,
};

export interface HeadlessDaemonCta {
  body: string;
  href: string;
  linkLabel: string;
}

export interface HeadlessDaemonResult {
  wrapperFilename: string;
  wrapperScript: string;
  scheduleFilename: string;
  scheduleLabel: string;
  scheduleConfig: string;
  activateCmd: string;
  overlapLabel: string;
  capLabel: string;
  verdict: string;
  cta: HeadlessDaemonCta;
}

export function clampMaxTurns(value: number): number {
  if (!Number.isFinite(value)) return HEADLESS_DAEMON_DEFAULTS.maxTurns;
  return Math.min(100, Math.max(5, Math.round(value)));
}

function shellEscapeSingle(raw: string): string {
  return raw.replace(/'/g, "'\\''");
}

function systemdCalendar(cadence: DaemonCadence): string {
  switch (cadence) {
    case "hourly":
      return "hourly";
    case "every-6h":
      return "00/6:00:00";
    case "weekdays":
      return "Mon..Fri 07:00:00";
    case "nightly":
    default:
      return "*-*-* 03:00:00";
  }
}

function cronExpression(cadence: DaemonCadence): string {
  switch (cadence) {
    case "hourly":
      return "0 * * * *";
    case "every-6h":
      return "0 */6 * * *";
    case "weekdays":
      return "0 7 * * 1-5";
    case "nightly":
    default:
      return "0 3 * * *";
  }
}

function launchdIntervalBlock(cadence: DaemonCadence): string {
  if (cadence === "hourly") {
    return "  <key>StartInterval</key>\n  <integer>3600</integer>";
  }
  if (cadence === "every-6h") {
    return "  <key>StartInterval</key>\n  <integer>21600</integer>";
  }
  if (cadence === "weekdays") {
    return [
      "  <key>StartCalendarInterval</key>",
      "  <array>",
      ...[1, 2, 3, 4, 5].map(
        (wd) =>
          `    <dict><key>Weekday</key><integer>${wd}</integer><key>Hour</key><integer>7</integer><key>Minute</key><integer>0</integer></dict>`,
      ),
      "  </array>",
    ].join("\n");
  }
  return [
    "  <key>StartCalendarInterval</key>",
    "  <dict>",
    "    <key>Hour</key><integer>3</integer>",
    "    <key>Minute</key><integer>0</integer>",
    "  </dict>",
  ].join("\n");
}

function agentCommandLines(input: HeadlessDaemonInput, promptEscaped: string): string[] {
  const turns = clampMaxTurns(input.maxTurns);
  if (input.agent === "claude-code") {
    if (input.safety === "readonly") {
      return [
        `timeout 1800 claude -p '${promptEscaped}' \\`,
        `  --allowedTools "Read,Glob,Grep" \\`,
        `  --max-turns ${turns} \\`,
        `  --output-format json`,
      ];
    }
    if (input.safety === "isolated-bypass") {
      return [
        `timeout 1800 claude -p '${promptEscaped}' \\`,
        `  --dangerously-skip-permissions \\`,
        `  --max-turns ${turns} \\`,
        `  --output-format json`,
      ];
    }
    return [
      `timeout 1800 claude -p '${promptEscaped}' \\`,
      `  --allowedTools "Read,Edit,Write,Glob,Grep,Bash(npm test:*)" \\`,
      `  --max-turns ${turns} \\`,
      `  --output-format json`,
    ];
  }

  // Codex CLI
  if (input.safety === "readonly") {
    return [
      `timeout 1800 codex exec --sandbox read-only '${promptEscaped}'`,
    ];
  }
  if (input.safety === "isolated-bypass") {
    return [
      `timeout 1800 codex exec --dangerously-bypass-approvals-and-sandbox '${promptEscaped}'`,
    ];
  }
  return [
    `timeout 1800 codex exec --sandbox workspace-write '${promptEscaped}'`,
  ];
}

export function buildHeadlessDaemon(
  input: HeadlessDaemonInput,
  custom?: HeadlessDaemonCustom,
): HeadlessDaemonResult {
  const turns = clampMaxTurns(input.maxTurns);
  const workdir = custom?.workdir?.trim() || "/home/agent/repo";
  const prompt =
    custom?.prompt?.trim() ||
    "Run the test suite, inspect any failure, open a scoped fix on a new branch, and print a short summary.";
  const safeWorkdir = shellEscapeSingle(workdir);
  const safePrompt = shellEscapeSingle(prompt);
  const cliLines = agentCommandLines(input, safePrompt);

  const lockLines = input.useFlock
    ? [
        'LOCKFILE="/tmp/hivra-headless-agent.lock"',
        'exec 9>"$LOCKFILE"',
        'if ! flock -n 9; then',
        '  echo "[$(date -Is)] Previous run still active; skipping." >> "$LOGFILE"',
        "  exit 0",
        "fi",
        "",
      ]
    : [];

  const wrapperScript = [
    "#!/usr/bin/env bash",
    "set -Eeuo pipefail",
    "",
    '# Explicit PATH so cron/systemd finds node, claude, or codex',
    'export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"',
    `WORKDIR='${safeWorkdir}'`,
    'LOGFILE="$HOME/agent-daemon.log"',
    "",
    ...lockLines,
    'cd "$WORKDIR"',
    'echo "[$(date -Is)] Starting scheduled agent run" >> "$LOGFILE"',
    ...cliLines.map((line, idx) =>
      idx === cliLines.length - 1 ? `${line} >> "$LOGFILE" 2>&1` : line,
    ),
    'echo "[$(date -Is)] Run finished" >> "$LOGFILE"',
    "",
  ].join("\n");

  let scheduleFilename: string;
  let scheduleLabel: string;
  let scheduleConfig: string;
  let activateCmd: string;

  if (input.scheduler === "systemd") {
    scheduleFilename = "agent-job.timer";
    scheduleLabel = "systemd user service + timer (~/.config/systemd/user/)";
    scheduleConfig = [
      "# Save as ~/.config/systemd/user/agent-job.service",
      "[Unit]",
      "Description=Scheduled headless AI coding agent run",
      "After=network-online.target",
      "",
      "[Service]",
      "Type=oneshot",
      `WorkingDirectory=${workdir}`,
      `ExecStart=/usr/bin/env bash ${workdir}/run-agent.sh`,
      "NoNewPrivileges=true",
      "",
      "# Save as ~/.config/systemd/user/agent-job.timer",
      "[Unit]",
      "Description=Schedule for headless AI coding agent",
      "",
      "[Timer]",
      `OnCalendar=${systemdCalendar(input.cadence)}`,
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n");
    activateCmd =
      "chmod +x run-agent.sh && systemctl --user daemon-reload && systemctl --user enable --now agent-job.timer && loginctl enable-linger $USER";
  } else if (input.scheduler === "launchd") {
    scheduleFilename = "com.agent.daemon.plist";
    scheduleLabel = "macOS launchd plist (~/Library/LaunchAgents/com.agent.daemon.plist)";
    scheduleConfig = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      "<dict>",
      "  <key>Label</key><string>com.agent.daemon</string>",
      "  <key>ProgramArguments</key>",
      "  <array>",
      "    <string>/bin/bash</string>",
      `    <string>${workdir}/run-agent.sh</string>`,
      "  </array>",
      launchdIntervalBlock(input.cadence),
      `  <key>StandardOutPath</key><string>${workdir}/agent-launchd.log</string>`,
      `  <key>StandardErrorPath</key><string>${workdir}/agent-launchd.log</string>`,
      "</dict>",
      "</plist>",
      "",
    ].join("\n");
    activateCmd =
      "chmod +x run-agent.sh && launchctl unload ~/Library/LaunchAgents/com.agent.daemon.plist 2>/dev/null; launchctl load ~/Library/LaunchAgents/com.agent.daemon.plist";
  } else {
    scheduleFilename = "agent-job.cron";
    scheduleLabel = "crontab entry (crontab -e)";
    scheduleConfig = [
      "# Run crontab -e and paste this line:",
      `${cronExpression(input.cadence)} /usr/bin/env bash '${safeWorkdir}/run-agent.sh'`,
      "",
    ].join("\n");
    activateCmd = "chmod +x run-agent.sh && crontab -l";
  }

  const overlapLabel = input.useFlock ? "flock -n guard" : "No overlap guard";
  const capLabel =
    input.agent === "claude-code" ? `${turns} turns + 30m` : "30m timeout + sandbox";

  let verdict: string;
  if (input.scheduler === "launchd") {
    verdict = `Generates run-agent.sh (${overlapLabel}, ${capLabel}) plus a macOS launchd plist. Note that macOS skips or delays launchd jobs while the laptop lid is closed or asleep.`;
  } else if (input.safety === "isolated-bypass") {
    verdict = `Generates run-agent.sh with full permission bypass (${overlapLabel}, ${capLabel}) and ${input.scheduler} schedule. Run full bypass only inside an isolated VM with no personal SSH keys or production secrets.`;
  } else {
    verdict = `Generates run-agent.sh with explicit PATH, ${overlapLabel}, and ${capLabel}, paired with a ${input.scheduler} schedule that will not pile up overlapping agent processes.`;
  }

  const cta: HeadlessDaemonCta =
    input.safety === "isolated-bypass"
      ? {
          body: "Before running full bypass on a schedule, check what credentials live on that machine or move the job onto an isolated Linux computer. Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
          href: "/tools/claude-code-permissions-check",
          linkLabel: "Check permissions blast radius",
        }
      : {
          body: "A laptop misses overnight cron and launchd schedules whenever the lid closes. If you want a Linux computer that stays on without managing home uptime, Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
          href: PUBLIC_START_HREF,
          linkLabel: "Start on the $9.99 plan",
        };

  return {
    wrapperFilename: "run-agent.sh",
    wrapperScript,
    scheduleFilename,
    scheduleLabel,
    scheduleConfig,
    activateCmd,
    overlapLabel,
    capLabel,
    verdict,
    cta,
  };
}

export function formatHeadlessDaemonSummary(
  input: HeadlessDaemonInput,
  result: HeadlessDaemonResult,
  shareUrl: string,
): string {
  return [
    `Headless agent daemon (${input.agent}, ${input.scheduler}, ${input.cadence}):`,
    `Safety: ${input.safety} | Overlap: ${result.overlapLabel} | Cap: ${result.capLabel}`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
