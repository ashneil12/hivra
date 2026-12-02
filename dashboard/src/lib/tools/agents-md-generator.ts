// Pure generator logic for /tools/agents-md-generator.
//
// Builds a concise, repo-ready AGENTS.md and/or CLAUDE.md instruction file
// tailored to stack, run mode (interactive, unattended PR worker, read-only
// audit), and selected guardrails. Free-text command overrides stay strictly
// in the browser and never enter shareable URLs.

import { PUBLIC_START_HREF } from "@/lib/public-start";

export const AGENTS_MD_FACTS = {
  lastVerified: "2026-10-05",
  sources: [
    {
      label: "Anthropic Claude Code memory and CLAUDE.md documentation",
      url: "https://docs.anthropic.com/en/docs/claude-code/memory",
    },
    {
      label: "OpenAI Codex AGENTS.md guide",
      url: "https://developers.openai.com/codex/guides/agents-md",
    },
  ],
} as const;

export const AGENTS_MD_FORMATS = ["both", "agents-md", "claude-md"] as const;
export type AgentsMdFormat = (typeof AGENTS_MD_FORMATS)[number];

export const AGENTS_MD_STACKS = ["nextjs-ts", "python", "go", "rust", "general"] as const;
export type AgentsMdStack = (typeof AGENTS_MD_STACKS)[number];

export const AGENTS_MD_MODES = ["unattended-pr", "interactive", "readonly-audit"] as const;
export type AgentsMdMode = (typeof AGENTS_MD_MODES)[number];

export const AGENTS_MD_GUARDRAILS = [
  "tests-first",
  "no-main-push",
  "protect-secrets",
  "small-diffs",
  "progress-log",
] as const;
export type AgentsMdGuardrailKey = (typeof AGENTS_MD_GUARDRAILS)[number];

export const AGENTS_MD_FORMAT_OPTIONS: readonly { value: AgentsMdFormat; label: string }[] = [
  { value: "both", label: "AGENTS.md + CLAUDE.md pointer (both tools)" },
  { value: "agents-md", label: "AGENTS.md only (Codex, Cursor, open standard)" },
  { value: "claude-md", label: "CLAUDE.md only (Claude Code)" },
];

export const AGENTS_MD_STACK_OPTIONS: readonly { value: AgentsMdStack; label: string }[] = [
  { value: "nextjs-ts", label: "Next.js / TypeScript" },
  { value: "python", label: "Python (pytest + ruff)" },
  { value: "go", label: "Go (go test + vet)" },
  { value: "rust", label: "Rust (cargo test + clippy)" },
  { value: "general", label: "General / polyglot repo" },
];

export const AGENTS_MD_MODE_OPTIONS: readonly { value: AgentsMdMode; label: string }[] = [
  { value: "unattended-pr", label: "Unattended PR worker (overnight / background)" },
  { value: "interactive", label: "Interactive pair coding (human at keyboard)" },
  { value: "readonly-audit", label: "Read-only code review and audit" },
];

export const AGENTS_MD_GUARDRAIL_OPTIONS: readonly {
  key: AgentsMdGuardrailKey;
  label: string;
  rule: string;
}[] = [
  {
    key: "tests-first",
    label: "Require tests on every fix",
    rule: "Run the test suite before and after changes. Add or update a regression test for every bug fix.",
  },
  {
    key: "no-main-push",
    label: "Block direct pushes to main",
    rule: "Never push or commit directly to main. Work on a feature branch and open a pull request.",
  },
  {
    key: "protect-secrets",
    label: "Block .env and secret leaks",
    rule: "Never read, print, or commit .env files, private keys, or API tokens. Stop if a command asks for credentials.",
  },
  {
    key: "small-diffs",
    label: "Keep diffs scoped and reversible",
    rule: "Touch only files required for the task. Do not reformat unrelated files or upgrade dependencies unasked.",
  },
  {
    key: "progress-log",
    label: "Write a progress handoff note",
    rule: "Before stopping or handing off, record commands run, test output, and open questions in the PR or work log.",
  },
];

interface StackPreset {
  label: string;
  install: string;
  test: string;
  lint: string;
  build: string;
}

export const AGENTS_MD_STACK_PRESETS: Record<AgentsMdStack, StackPreset> = {
  "nextjs-ts": {
    label: "Next.js / TypeScript",
    install: "npm ci",
    test: "npm test",
    lint: "npm run lint && npm run typecheck",
    build: "npm run build",
  },
  python: {
    label: "Python",
    install: "uv sync",
    test: "pytest",
    lint: "ruff check .",
    build: "python -m build",
  },
  go: {
    label: "Go",
    install: "go mod download",
    test: "go test ./...",
    lint: "go vet ./...",
    build: "go build ./...",
  },
  rust: {
    label: "Rust",
    install: "cargo fetch",
    test: "cargo test",
    lint: "cargo clippy --all-targets -- -D warnings",
    build: "cargo build",
  },
  general: {
    label: "General repository",
    install: "# add your install command",
    test: "# add your test command",
    lint: "# add your lint command",
    build: "# add your build command",
  },
};

export interface AgentsMdInput {
  format: AgentsMdFormat;
  stack: AgentsMdStack;
  mode: AgentsMdMode;
  guardrails: AgentsMdGuardrailKey[];
}

export interface AgentsMdCustomCommands {
  testCmd?: string;
  lintCmd?: string;
}

export const AGENTS_MD_DEFAULTS: AgentsMdInput = {
  format: "both",
  stack: "nextjs-ts",
  mode: "unattended-pr",
  guardrails: ["tests-first", "no-main-push", "protect-secrets", "progress-log"],
};

export interface AgentsMdCta {
  body: string;
  href: string;
  linkLabel: string;
}

export interface AgentsMdResult {
  primaryFilename: "AGENTS.md" | "CLAUDE.md";
  primaryContent: string;
  claudePointerContent: string | null;
  lineCount: number;
  estimatedTokens: number;
  verdict: string;
  cta: AgentsMdCta;
}

function canonicalGuardrails(keys: readonly AgentsMdGuardrailKey[]): AgentsMdGuardrailKey[] {
  return AGENTS_MD_GUARDRAILS.filter((k) => keys.includes(k));
}

function modeSection(mode: AgentsMdMode): string[] {
  if (mode === "readonly-audit") {
    return [
      "## Operating mode: Read-only audit",
      "- Do not edit files, install packages, or run mutating commands.",
      "- Report findings with exact file paths, line numbers, and reproduction steps.",
      "- Separate confirmed defects from hypotheses.",
    ];
  }
  if (mode === "interactive") {
    return [
      "## Operating mode: Interactive pair coding",
      "- Ask before changing public APIs, database schemas, or deployment configs.",
      "- Run the narrowest relevant test after each edit; run the full suite before committing.",
      "- Summarize what changed and what was verified at the end of each task.",
    ];
  }
  return [
    "## Operating mode: Unattended PR worker",
    "- Work on a new branch off the default branch; never push directly to main or deploy to production.",
    "- If requirements are ambiguous or a verification command fails twice, stop and leave a clear note instead of guessing.",
    "- Keep commits small and verifiable. Include exact test output in the pull request description.",
  ];
}

export function buildAgentsMd(
  input: AgentsMdInput,
  custom?: AgentsMdCustomCommands,
): AgentsMdResult {
  const preset = AGENTS_MD_STACK_PRESETS[input.stack];
  const testCmd = custom?.testCmd?.trim() || preset.test;
  const lintCmd = custom?.lintCmd?.trim() || preset.lint;
  const activeGuardrails = canonicalGuardrails(input.guardrails);
  const primaryFilename: "AGENTS.md" | "CLAUDE.md" =
    input.format === "claude-md" ? "CLAUDE.md" : "AGENTS.md";

  const lines: string[] = [
    `# ${primaryFilename === "CLAUDE.md" ? "CLAUDE.md" : "AGENTS.md"}`,
    "",
    `Repository instructions for coding agents (${preset.label}). Keep this file short and factual.`,
    "",
    "## Commands",
    "```bash",
    `# Install dependencies`,
    preset.install,
    "",
    `# Run tests`,
    testCmd,
    "",
    `# Lint and typecheck`,
    lintCmd,
    "",
    `# Production build`,
    preset.build,
    "```",
    "",
    ...modeSection(input.mode),
    "",
    "## Guardrails",
  ];

  if (activeGuardrails.length === 0) {
    lines.push("- State your verification commands and stop if an action requires production credentials.");
  } else {
    for (const key of activeGuardrails) {
      const opt = AGENTS_MD_GUARDRAIL_OPTIONS.find((item) => item.key === key);
      if (opt) lines.push(`- ${opt.rule}`);
    }
  }

  lines.push(
    "",
    "## Done checklist",
    input.mode === "readonly-audit"
      ? "- Every finding cites a verified file path and line range."
      : "- Relevant tests and lint pass on the final diff.",
    input.mode === "readonly-audit"
      ? "- No files were modified in the working tree."
      : "- No secrets, temporary files, or unrelated edits remain in git status.",
    "",
  );

  const primaryContent = lines.join("\n");
  const claudePointerContent =
    input.format === "both"
      ? [
          "# CLAUDE.md",
          "",
          "Shared repository rules live in `@AGENTS.md` so Claude Code and Codex stay in sync.",
          "",
          "@AGENTS.md",
          "",
        ].join("\n")
      : null;

  const lineCount = primaryContent.split("\n").length - 1;
  const estimatedTokens = Math.max(1, Math.round(primaryContent.length / 4));

  let verdict: string;
  if (input.format === "both") {
    verdict = `Generates a ${lineCount}-line AGENTS.md (~${estimatedTokens} tokens) plus a 5-line CLAUDE.md pointer (@AGENTS.md) so Claude Code and Codex read one source of truth without duplicating rules.`;
  } else if (input.format === "claude-md") {
    verdict = `Generates a ${lineCount}-line CLAUDE.md (~${estimatedTokens} tokens). Keeping instructions concise leaves more context for actual code and improves rule adherence.`;
  } else {
    verdict = `Generates a ${lineCount}-line AGENTS.md (~${estimatedTokens} tokens) compatible with OpenAI Codex and tools that follow the AGENTS.md convention.`;
  }

  const cta: AgentsMdCta =
    input.mode === "unattended-pr"
      ? {
          body: "An instruction file guides the model, but it is not a hard sandbox. For unattended overnight runs, pair AGENTS.md with a separate Linux computer that holds only that project's repo and keys. Hivra starts at $9.99 a month for 2 vCPU and 4 GB, not paused for inactivity.",
          href: PUBLIC_START_HREF,
          linkLabel: "Start on the $9.99 plan",
        }
      : {
          body: "Before loosening permission flags for longer runs, check what your agent can actually reach on your current machine.",
          href: "/tools/claude-code-permissions-check",
          linkLabel: "Run the permissions risk check",
        };

  return {
    primaryFilename,
    primaryContent,
    claudePointerContent,
    lineCount,
    estimatedTokens,
    verdict,
    cta,
  };
}

export function formatAgentsMdSummary(
  input: AgentsMdInput,
  result: AgentsMdResult,
  shareUrl: string,
): string {
  const stackLabel = AGENTS_MD_STACK_PRESETS[input.stack].label;
  return [
    `${result.primaryFilename} template (${stackLabel}, ${input.mode}):`,
    `${result.lineCount} lines (~${result.estimatedTokens} tokens), ${input.guardrails.length} guardrails enabled.`,
    result.verdict,
    shareUrl,
  ].join("\n");
}
