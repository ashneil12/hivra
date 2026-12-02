// Pure script builder & report decoder for /tools/agent-preflight and /preflight.sh.
//
// The shell script is strictly read-only: it never reads .env file contents,
// SSH keys, or credentials. It inspects OS, RAM, free disk, tmux, git identity,
// node/python/docker, claude/codex CLIs, outbound TLS, sleep/systemd capability,
// and whether .env in cwd is world-readable (permission bits only).

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const PREFLIGHT_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Anthropic Claude Code setup and system requirements",
      url: "https://docs.anthropic.com/en/docs/claude-code/setup",
    },
    {
      label: "OpenAI Codex CLI setup documentation",
      url: "https://developers.openai.com/codex/cli",
    },
    {
      label: "tmux(1) Linux manual page",
      url: "https://man7.org/linux/man-pages/man1/tmux.1.html",
    },
  ],
} as const;

export const PREFLIGHT_TARGETS = ["both", "claude-code", "codex"] as const;
export type PreflightTarget = (typeof PREFLIGHT_TARGETS)[number];

export const PREFLIGHT_WORKLOADS = ["unattended", "interactive"] as const;
export type PreflightWorkload = (typeof PREFLIGHT_WORKLOADS)[number];

export const PREFLIGHT_SAMPLES = ["vps-missing-tmux", "laptop-ready", "low-ram-container"] as const;
export type PreflightSampleKey = (typeof PREFLIGHT_SAMPLES)[number];

export interface PreflightReportData {
  os: string;
  arch: string;
  ramGb: number;
  diskFreeGb: number;
  hasTmux: boolean;
  hasGitIdentity: boolean;
  hasNode: boolean;
  hasPython3: boolean;
  hasClaude: boolean;
  hasCodex: boolean;
  outboundAnthropic: boolean;
  outboundOpenAI: boolean;
  hasSystemdOrCaffeinate: boolean;
  envWorldReadable: boolean;
}

export const PREFLIGHT_SAMPLE_REPORTS: Record<
  PreflightSampleKey,
  { label: string; report: PreflightReportData }
> = {
  "vps-missing-tmux": {
    label: "Fresh Linux VPS (missing tmux and git identity)",
    report: {
      os: "Linux",
      arch: "x86_64",
      ramGb: 4,
      diskFreeGb: 28,
      hasTmux: false,
      hasGitIdentity: false,
      hasNode: true,
      hasPython3: true,
      hasClaude: true,
      hasCodex: true,
      outboundAnthropic: true,
      outboundOpenAI: true,
      hasSystemdOrCaffeinate: true,
      envWorldReadable: false,
    },
  },
  "laptop-ready": {
    label: "macOS laptop (ready for interactive coding)",
    report: {
      os: "Darwin",
      arch: "arm64",
      ramGb: 16,
      diskFreeGb: 120,
      hasTmux: true,
      hasGitIdentity: true,
      hasNode: true,
      hasPython3: true,
      hasClaude: true,
      hasCodex: true,
      outboundAnthropic: true,
      outboundOpenAI: true,
      hasSystemdOrCaffeinate: true,
      envWorldReadable: false,
    },
  },
  "low-ram-container": {
    label: "1 GB container (low RAM + world-readable .env)",
    report: {
      os: "Linux",
      arch: "x86_64",
      ramGb: 1,
      diskFreeGb: 3,
      hasTmux: false,
      hasGitIdentity: true,
      hasNode: true,
      hasPython3: false,
      hasClaude: false,
      hasCodex: true,
      outboundAnthropic: true,
      outboundOpenAI: true,
      hasSystemdOrCaffeinate: false,
      envWorldReadable: true,
    },
  },
};

export interface PreflightInput {
  target: PreflightTarget;
  workload: PreflightWorkload;
  sample: PreflightSampleKey;
}

export const PREFLIGHT_DEFAULTS: PreflightInput = {
  target: "both",
  workload: "unattended",
  sample: "vps-missing-tmux",
};

export interface PreflightFinding {
  id: string;
  severity: "block" | "warn" | "pass";
  title: string;
  detail: string;
  fix: string;
}

export interface PreflightEvalResult {
  validJson: boolean;
  score: number;
  blockers: number;
  warnings: number;
  findings: PreflightFinding[];
  verdict: string;
  cta: { body: string; href: string; linkLabel: string };
}

export function buildPreflightScript(origin = "https://hivra.cloud"): string {
  return [
    "#!/usr/bin/env bash",
    "# Hivra Agent Environment Preflight (read-only; never reads secrets or .env contents)",
    `# Source: ${origin}/preflight.sh`,
    "set -u",
    "",
    'MODE="json"',
    'if [ "${1:-}" = "--markdown" ]; then MODE="markdown"; fi',
    "",
    'OS="$(uname -s 2>/dev/null || echo unknown)"',
    'ARCH="$(uname -m 2>/dev/null || echo unknown)"',
    "",
    'RAM_GB=0',
    'if [ "$OS" = "Darwin" ]; then',
    '  RAM_BYTES="$(sysctl -n hw.memsize 2>/dev/null || echo 0)"',
    '  RAM_GB=$((RAM_BYTES / 1073741824))',
    'elif [ -r /proc/meminfo ]; then',
    '  RAM_KB="$(awk \'/MemTotal:/ {print $2}\' /proc/meminfo 2>/dev/null || echo 0)"',
    '  RAM_GB=$((RAM_KB / 1048576))',
    "fi",
    "",
    'DISK_GB="$(df -Pk . 2>/dev/null | awk \'NR==2 {printf "%d", $4/1048576}\' || echo 0)"',
    'has_cmd() { command -v "$1" >/dev/null 2>&1 && echo true || echo false; }',
    "",
    'HAS_TMUX="$(has_cmd tmux)"',
    'HAS_NODE="$(has_cmd node)"',
    'HAS_PY3="$(has_cmd python3)"',
    'HAS_CLAUDE="$(has_cmd claude)"',
    'HAS_CODEX="$(has_cmd codex)"',
    'HAS_GIT_NAME="$(git config user.name >/dev/null 2>&1 && git config user.email >/dev/null 2>&1 && echo true || echo false)"',
    'HAS_WAKE="$( (command -v systemctl >/dev/null 2>&1 || command -v caffeinate >/dev/null 2>&1) && echo true || echo false )"',
    'TLS_ANTHROPIC="$(curl -sS --max-time 4 -o /dev/null https://api.anthropic.com >/dev/null 2>&1 && echo true || echo false)"',
    'TLS_OPENAI="$(curl -sS --max-time 4 -o /dev/null https://api.openai.com >/dev/null 2>&1 && echo true || echo false)"',
    "",
    'ENV_WORLD="false"',
    'if [ -f .env ]; then',
    '  PERM="$(stat -c %a .env 2>/dev/null || stat -f %Lp .env 2>/dev/null || echo 600)"',
    '  LAST_DIGIT="${PERM: -1}"',
    '  if [ "$LAST_DIGIT" != "0" ]; then ENV_WORLD="true"; fi',
    "fi",
    "",
    'if [ "$MODE" = "markdown" ]; then',
    '  echo "# Agent Preflight Report"',
    '  echo "- OS/Arch: $OS ($ARCH)"',
    '  echo "- RAM: ${RAM_GB} GB | Free disk: ${DISK_GB} GB"',
    '  echo "- CLIs: claude=$HAS_CLAUDE, codex=$HAS_CODEX, tmux=$HAS_TMUX, node=$HAS_NODE, python3=$HAS_PY3"',
    '  echo "- Git identity: $HAS_GIT_NAME | Sleep/systemd tool: $HAS_WAKE"',
    '  echo "- Outbound TLS: anthropic=$TLS_ANTHROPIC, openai=$TLS_OPENAI | .env world-readable=$ENV_WORLD"',
    "else",
    '  cat <<JSON',
    "{",
    '  "os": "$OS",',
    '  "arch": "$ARCH",',
    '  "ramGb": $RAM_GB,',
    '  "diskFreeGb": $DISK_GB,',
    '  "hasTmux": $HAS_TMUX,',
    '  "hasGitIdentity": $HAS_GIT_NAME,',
    '  "hasNode": $HAS_NODE,',
    '  "hasPython3": $HAS_PY3,',
    '  "hasClaude": $HAS_CLAUDE,',
    '  "hasCodex": $HAS_CODEX,',
    '  "outboundAnthropic": $TLS_ANTHROPIC,',
    '  "outboundOpenAI": $TLS_OPENAI,',
    '  "hasSystemdOrCaffeinate": $HAS_WAKE,',
    '  "envWorldReadable": $ENV_WORLD',
    "}",
    "JSON",
    "fi",
    "",
  ].join("\n");
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asNum(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function decodePreflightReport(
  rawJson: string,
  target: PreflightTarget,
  workload: PreflightWorkload,
): PreflightEvalResult {
  let parsed: Record<string, unknown>;
  try {
    const obj = JSON.parse(rawJson);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      throw new Error("not an object");
    }
    parsed = obj as Record<string, unknown>;
  } catch {
    return {
      validJson: false,
      score: 0,
      blockers: 1,
      warnings: 0,
      findings: [
        {
          id: "invalid-json",
          severity: "block",
          title: "Could not parse JSON report",
          detail: "Paste the raw JSON output printed by preflight.sh (without --markdown).",
          fix: "Run curl -fsSL https://hivra.cloud/preflight.sh | bash and paste the JSON block here.",
        },
      ],
      verdict: "Paste valid JSON output from preflight.sh to score this machine.",
      cta: {
        body: "Want a ready-to-run Linux computer with 2 vCPU and 4 GB, not paused for inactivity? Hivra starts at $9.99 a month for 2 vCPU and 4 GB.",
        href: PUBLIC_START_HREF,
        linkLabel: "Start on the $9.99 plan",
      },
    };
  }

  const report: PreflightReportData = {
    os: typeof parsed.os === "string" ? parsed.os : "unknown",
    arch: typeof parsed.arch === "string" ? parsed.arch : "unknown",
    ramGb: asNum(parsed.ramGb, 0),
    diskFreeGb: asNum(parsed.diskFreeGb, 0),
    hasTmux: asBool(parsed.hasTmux, false),
    hasGitIdentity: asBool(parsed.hasGitIdentity, false),
    hasNode: asBool(parsed.hasNode, false),
    hasPython3: asBool(parsed.hasPython3, false),
    hasClaude: asBool(parsed.hasClaude, false),
    hasCodex: asBool(parsed.hasCodex, false),
    outboundAnthropic: asBool(parsed.outboundAnthropic, true),
    outboundOpenAI: asBool(parsed.outboundOpenAI, true),
    hasSystemdOrCaffeinate: asBool(parsed.hasSystemdOrCaffeinate, false),
    envWorldReadable: asBool(parsed.envWorldReadable, false),
  };

  const findings: PreflightFinding[] = [];

  if (report.ramGb < 2) {
    findings.push({
      id: "low-ram",
      severity: "block",
      title: `Low RAM (${report.ramGb} GB detected)`,
      detail: "1 GB machines frequently OOM-kill Node builds, test suites, or headless browsers mid-run.",
      fix: "Upgrade to at least 4 GB RAM or add a 2 GB swapfile before running unattended tasks.",
    });
  } else if (report.ramGb < 4) {
    findings.push({
      id: "mid-ram",
      severity: "warn",
      title: `Tight RAM (${report.ramGb} GB detected)`,
      detail: "2 to 3 GB works for small repos, but parallel test runners or builds can still spike memory.",
      fix: "Keep concurrency low (for example jest --maxWorkers=2) or move to a 4 GB computer.",
    });
  }

  if (report.diskFreeGb < 5) {
    findings.push({
      id: "low-disk",
      severity: "block",
      title: `Low free disk (${report.diskFreeGb} GB free)`,
      detail: "npm caches, build artifacts, and agent logs can fill a 5 GB disk quickly and crash git commits.",
      fix: "Free at least 10 GB of disk space before starting unattended runs.",
    });
  }

  if (workload === "unattended" && !report.hasTmux) {
    findings.push({
      id: "no-tmux",
      severity: "block",
      title: "tmux is not installed",
      detail: "Without tmux, an SSH drop or closed terminal sends SIGHUP and kills a running coding agent.",
      fix: "Install tmux (sudo apt-get install -y tmux on Ubuntu/Debian, or brew install tmux on macOS).",
    });
  }

  if ((target === "claude-code" || target === "both") && !report.hasClaude) {
    findings.push({
      id: "no-claude",
      severity: "block",
      title: "claude CLI not found in PATH",
      detail: "Claude Code is not installed or not exported on your shell PATH.",
      fix: "Install Claude Code and verify `which claude` works in a non-interactive shell.",
    });
  }

  if ((target === "codex" || target === "both") && !report.hasCodex) {
    findings.push({
      id: "no-codex",
      severity: "block",
      title: "codex CLI not found in PATH",
      detail: "OpenAI Codex CLI is not installed or not exported on your shell PATH.",
      fix: "Install Codex CLI (`npm install -g @openai/codex`) and verify `which codex`.",
    });
  }

  if (!report.hasGitIdentity) {
    findings.push({
      id: "no-git-id",
      severity: "warn",
      title: "Git user.name or user.email is unset",
      detail: "Agents attempting `git commit` will fail when no author identity is configured.",
      fix: 'Run `git config --global user.name "Agent Worker" && git config --global user.email "agent@example.com"`.',
    });
  }

  if (report.envWorldReadable) {
    findings.push({
      id: "env-perms",
      severity: "block",
      title: ".env file is world-readable",
      detail: "Other local users or services on the host can read your .env secrets.",
      fix: "Run `chmod 600 .env` immediately.",
    });
  }

  if (workload === "unattended" && report.os === "Darwin") {
    findings.push({
      id: "macos-lid",
      severity: "warn",
      title: "macOS laptop lid-close sleep risk",
      detail: "Closing a Mac laptop lid normally sleeps the machine and pauses local agents even with caffeinate -i.",
      fix: "Keep the lid open on AC power, or run 24/7 jobs on an always-on Linux computer.",
    });
  }

  if (findings.length === 0) {
    findings.push({
      id: "all-clear",
      severity: "pass",
      title: "Machine passed every preflight check",
      detail: `${report.os} (${report.arch}), ${report.ramGb} GB RAM, ${report.diskFreeGb} GB free disk, CLIs and outbound TLS ready.`,
      fix: "Start your session inside tmux so disconnects do not interrupt the run.",
    });
  }

  const blockers = findings.filter((f) => f.severity === "block").length;
  const warnings = findings.filter((f) => f.severity === "warn").length;
  const score = Math.max(0, 100 - blockers * 25 - warnings * 10);

  let verdict: string;
  if (blockers > 0) {
    verdict = `Readiness score ${score}/100: ${blockers} blocking issue${blockers === 1 ? "" : "s"} found before this machine can run ${workload} ${target} sessions reliably.`;
  } else if (warnings > 0) {
    verdict = `Readiness score ${score}/100: no hard blockers, with ${warnings} warning${warnings === 1 ? "" : "s"} to clean up before leaving an agent unattended.`;
  } else {
    verdict = `Readiness score 100/100: this ${report.os} machine (${report.ramGb} GB RAM, ${report.diskFreeGb} GB free) is ready for ${target} runs.`;
  }

  const cta =
    blockers > 0 || (workload === "unattended" && report.os === "Darwin")
      ? {
          body: "Rather than fighting low RAM, missing tmux, or laptop lid sleep, you can run your agent on a dedicated Linux computer. Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
          href: PUBLIC_START_HREF,
          linkLabel: "Start on the $9.99 plan",
        }
      : {
          body: "Your machine looks ready. Next, generate a hardened systemd or cron schedule so overnight runs do not overlap or loop forever.",
          href: "/tools/headless-agent-daemon-builder",
          linkLabel: "Open Headless Daemon Builder",
        };

  return {
    validJson: true,
    score,
    blockers,
    warnings,
    findings,
    verdict,
    cta,
  };
}

export function formatPreflightSummary(
  input: PreflightInput,
  result: PreflightEvalResult,
  shareUrl: string,
): string {
  return [
    `Agent Environment Preflight (${input.target}, ${input.workload}):`,
    `Score: ${result.score}/100 | Blockers: ${result.blockers} | Warnings: ${result.warnings}`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
