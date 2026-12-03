export const CODING_AGENT_CLIS = ["claude", "codex", "auto"] as const;
export type CodingAgentCli = (typeof CODING_AGENT_CLIS)[number];

export const CODING_AGENT_MODES = ["read_only", "edit"] as const;
export type CodingAgentMode = (typeof CODING_AGENT_MODES)[number];

export const CODING_CLI_MISSING_MARKER = "HIVRA_CODING_CLI_MISSING:";
const MAX_PROMPT_CHARS = 4000;
const MAX_WORKDIR_CHARS = 1024;

const STATIC_CODING_AGENT_LAUNCHER = [
  "set -e",
  'if [ -z "$HOME" ] || [ ! -w "$HOME" ]; then',
  '  if [ -w /tmp ]; then export HOME=/tmp; fi',
  "fi",
  'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"',
  'CLI="$1"; MODE="$2"; WORKDIR="$3"; PROMPT="$4"',
  'if [ -n "$WORKDIR" ]; then',
  '  cd -- "$WORKDIR" || { echo "Working directory not found: $WORKDIR" >&2; exit 2; }',
  "fi",
  'if [ "$CLI" = "auto" ]; then',
  "  if command -v claude >/dev/null 2>&1; then",
  '    CLI="claude"',
  "  elif command -v codex >/dev/null 2>&1; then",
  '    CLI="codex"',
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
  '    exec claude -p --output-format text --permission-mode acceptEdits --max-turns 12 -- "$PROMPT"',
  "  else",
  '    exec claude -p --output-format text --permission-mode plan --max-turns 8 -- "$PROMPT"',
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
  return raw === "claude" || raw === "codex" || raw === "auto" ? raw : null;
}

export function normalizeCodingAgentMode(raw: unknown): CodingAgentMode {
  return raw === "edit" ? "edit" : "read_only";
}

export function buildCodingAgentInvocation(input: {
  cli: unknown;
  mode?: unknown;
  prompt: unknown;
  workdir?: unknown;
}):
  | {
      ok: true;
      cli: CodingAgentCli;
      mode: CodingAgentMode;
      workdir: string;
      prompt: string;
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

  return {
    ok: true,
    cli,
    mode,
    workdir,
    prompt,
    argv: ["/bin/sh", "-c", STATIC_CODING_AGENT_LAUNCHER, "_", cli, mode, workdir, prompt],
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
  return "Neither Claude Code ('claude') nor Codex ('codex') CLI is installed on that machine yet. Install either one and sign in once to delegate coding tasks.";
}
