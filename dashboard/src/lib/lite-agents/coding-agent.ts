export const CODING_AGENT_CLIS = ["claude", "codex", "agy", "gemini", "auto"] as const;
export type CodingAgentCli = (typeof CODING_AGENT_CLIS)[number];

export const CODING_AGENT_MODES = ["read_only", "edit"] as const;
export type CodingAgentMode = (typeof CODING_AGENT_MODES)[number];

export const CODING_CLI_MISSING_MARKER = "HIVRA_CODING_CLI_MISSING:";
const MAX_PROMPT_CHARS = 4000;
const MAX_WORKDIR_CHARS = 1024;
export const DEFAULT_CLAUDE_EDIT_MAX_TURNS = 32;
export const DEFAULT_CLAUDE_READ_ONLY_MAX_TURNS = 20;
const MIN_CLAUDE_MAX_TURNS = 1;
const MAX_CLAUDE_MAX_TURNS = 100;

const STATIC_CODING_AGENT_LAUNCHER = [
  "set -e",
  'if [ -z "$HOME" ] || [ ! -w "$HOME" ]; then',
  '  if [ -w /tmp ]; then export HOME=/tmp; fi',
  "fi",
  'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"',
  'CLI="$1"; MODE="$2"; WORKDIR="$3"; PROMPT="$4"; MAX_TURNS="$5"',
  'if [ -n "$WORKDIR" ]; then',
  '  cd -- "$WORKDIR" || { echo "Working directory not found: $WORKDIR" >&2; exit 2; }',
  "fi",
  'if [ "$CLI" = "auto" ]; then',
  "  if command -v claude >/dev/null 2>&1; then",
  '    CLI="claude"',
  "  elif command -v codex >/dev/null 2>&1; then",
  '    CLI="codex"',
  "  elif command -v agy >/dev/null 2>&1; then",
  '    CLI="agy"',
  "  elif command -v gemini >/dev/null 2>&1; then",
  '    CLI="gemini"',
  "  else",
  '    echo "HIVRA_CODING_CLI_MISSING:auto" >&2',
  "    exit 127",
  "  fi",
  'elif ! command -v "$CLI" >/dev/null 2>&1; then',
  '  echo "HIVRA_CODING_CLI_MISSING:$CLI" >&2',
  "  exit 127",
  "fi",
  'if [ "$CLI" = "claude" ]; then',
  '  if [ "$MODE" = "edit" ]; then',
  '    TURNS="${MAX_TURNS:-32}"',
  '    exec claude -p --output-format text --permission-mode acceptEdits --max-turns "$TURNS" -- "$PROMPT"',
  "  else",
  '    TURNS="${MAX_TURNS:-20}"',
  '    exec claude -p --output-format text --permission-mode plan --max-turns "$TURNS" -- "$PROMPT"',
  "  fi",
  'elif [ "$CLI" = "agy" ]; then',
  '  if [ "$MODE" = "edit" ]; then',
  '    exec agy --output-format text --mode accept-edits --print="$PROMPT"',
  "  else",
  '    exec agy --output-format text --mode plan --print="$PROMPT"',
  "  fi",
  'elif [ "$CLI" = "gemini" ]; then',
  '  if [ "$MODE" = "edit" ]; then',
  '    exec gemini --approval-mode auto_edit --output-format text --prompt="$PROMPT"',
  "  else",
  '    exec gemini --approval-mode plan --output-format text --prompt="$PROMPT"',
  "  fi",
  "else",
  '  if [ "$MODE" = "edit" ]; then',
  '    exec codex exec --skip-git-repo-check --sandbox workspace-write -- "$PROMPT"',
  "  else",
  '    exec codex exec --skip-git-repo-check --sandbox read-only -- "$PROMPT"',
  "  fi",
  "fi",
].join("\n");

export function normalizeCodingAgentCli(raw: unknown): CodingAgentCli | null {
  return raw === "claude" || raw === "codex" || raw === "agy" || raw === "gemini" || raw === "auto" ? raw : null;
}

export function normalizeCodingAgentMode(raw: unknown): CodingAgentMode {
  return raw === "edit" ? "edit" : "read_only";
}

export function normalizeCodingAgentMaxTurns(raw: unknown, mode: CodingAgentMode): number {
  const fallback =
    mode === "edit" ? DEFAULT_CLAUDE_EDIT_MAX_TURNS : DEFAULT_CLAUDE_READ_ONLY_MAX_TURNS;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return fallback;
    return Math.max(MIN_CLAUDE_MAX_TURNS, Math.min(MAX_CLAUDE_MAX_TURNS, Math.trunc(raw)));
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.max(MIN_CLAUDE_MAX_TURNS, Math.min(MAX_CLAUDE_MAX_TURNS, Math.trunc(parsed)));
  }
  return fallback;
}

export function buildCodingAgentInvocation(input: {
  cli: unknown;
  mode?: unknown;
  prompt: unknown;
  workdir?: unknown;
  maxTurns?: unknown;
}):
  | {
      ok: true;
      cli: CodingAgentCli;
      mode: CodingAgentMode;
      workdir: string;
      prompt: string;
      maxTurns: number;
      argv: string[];
    }
  | { ok: false; error: string } {
  const cli = normalizeCodingAgentCli(input.cli);
  if (!cli) return { ok: false, error: "invalid_coding_cli" };

  const mode = normalizeCodingAgentMode(input.mode);
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (
    !prompt ||
    prompt.length > MAX_PROMPT_CHARS ||
    Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_CHARS ||
    prompt.includes("\u0000")
  ) {
    return { ok: false, error: "invalid_coding_prompt" };
  }

  let workdir = "";
  if (input.workdir !== undefined && input.workdir !== null && input.workdir !== "") {
    if (typeof input.workdir !== "string") {
      return { ok: false, error: "invalid_workdir" };
    }
    workdir = input.workdir.trim();
    if (workdir.length > MAX_WORKDIR_CHARS || workdir.includes("\u0000") || /[\r\n]/.test(workdir)) {
      return { ok: false, error: "invalid_workdir" };
    }
  }

  const maxTurns = normalizeCodingAgentMaxTurns(input.maxTurns, mode);

  return {
    ok: true,
    cli,
    mode,
    workdir,
    prompt,
    maxTurns,
    argv: [
      "/bin/sh",
      "-c",
      STATIC_CODING_AGENT_LAUNCHER,
      "_",
      cli,
      mode,
      workdir,
      prompt,
      String(maxTurns),
    ],
  };
}

export function detectMissingCodingCliHint(stderr: string, exitCode: number | null): string | null {
  if (exitCode !== 127 && !stderr.includes(CODING_CLI_MISSING_MARKER)) {
    return null;
  }
  const idx = stderr.indexOf(CODING_CLI_MISSING_MARKER);
  if (idx === -1) return null;
  const after = stderr.slice(idx + CODING_CLI_MISSING_MARKER.length).split(/[\r\n\s]/)[0];
  if (after === "claude") {
    return "Claude Code CLI ('claude') is not installed on that machine yet. Install it with 'npm install -g @anthropic-ai/claude-code' and sign in with 'claude' once.";
  }
  if (after === "codex") {
    return "OpenAI Codex CLI ('codex') is not installed on that machine yet. Install it with 'npm install -g @openai/codex' and sign in with 'codex login' once.";
  }
  if (after === "agy") {
    return "Antigravity CLI ('agy') is not installed on that machine yet. Install it and sign in with 'agy login' once.";
  }
  if (after === "gemini") {
    return "Gemini CLI ('gemini') is not installed on that machine yet. Install it with 'npm install -g @google/gemini-cli' and sign in once.";
  }
  return "Neither Claude Code ('claude'), Codex ('codex'), Antigravity ('agy'), nor Gemini ('gemini') CLI is installed on that machine yet. Install any one and sign in once to delegate coding tasks.";
}
