import {
  createHelpResolver,
  formatRootHelp,
  OSS_CLOUD_FOOTER,
} from "./cli-ergonomics.mjs";
import { VALID_RISK_TIERS } from "./accountability/index.mjs";
import { QA_TARGET_ENVS } from "./qa/index.mjs";

export const VERIFY_HELP_RESOLVER = createHelpResolver({
  bin: "hivra-verify",
  rootHelp: formatRootHelp({
    title: "hivra-verify - Goal contracts, signed QA receipts, diff audits, and anti-cheat verification CLI",
    usage: [
      "hivra-verify status [--cwd <dir>] [--accountability-dir <dir>] [--json]",
      "hivra-verify goal-check [--expect <expr>]... [--expected-count <n>] [--expected-state <str>] [--text <str>]... [--cwd <dir>] [--json]",
      "hivra-verify check-command <command|--stdin> [--strict-verify] [--protected <glob,...>] [--json]",
      "hivra-verify qa-plan init [--cwd <dir>] [--env local|cloud_computer|ephemeral_vm] [--out <file.json>] [--json]",
      "hivra-verify qa-plan validate <plan.json> [--json]",
      "hivra-verify receipt build --title <title> [--scenario <id:pass|fail>]... [--out <file.json>] [--json]",
      "hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]",
      "hivra-verify diff-audit [--cwd <dir>] [--stdin] [--allow-test-removal] [--allow-test-skip] [--json]",
      "hivra-verify contract <create|status> [args...] [--json]",
      "hivra-verify <command> --help",
      "hivra-verify --version [--json]",
    ],
    commands: [
      ["status", "Inspect active task contract status in the current workspace (alias for `contract status`)"],
      ["goal-check", "Evaluate machine-checkable goal contracts and detect partial-completion claims (exit 1 on RED/INCOMPLETE)"],
      ["check-command", "Audit a shell command (or --stdin) for verification cheats (--no-verify, || true, | cat; exit 1 if blocked)"],
      ["qa-plan", "Generate or validate deterministic QA plan JSON with SHA-256 content hashes"],
      ["receipt", "Build and cryptographically verify SHA-256 / HMAC-SHA256 signed QA receipts (exit 1 on tamper/invalid)"],
      ["diff-audit", "Audit git working-tree diffs (or piped --stdin diff) for lint suppressions, skipped tests, stubs, or silent catches"],
      ["contract", "Create or inspect immutable HMAC-signed task contracts (idempotent on matching goal)"],
    ],
    examples: [
      'hivra-verify check-command "git commit --no-verify" --json',
      'hivra-verify contract create --goal "Ship clean CLI fixes" --json',
      "hivra-verify status --json",
    ],
    footer: OSS_CLOUD_FOOTER,
  }),
  subcommands: {
    status: {
      summary: "Inspect active task contract status in the current workspace",
      usage: ["hivra-verify status [--cwd <dir>] [--accountability-dir <dir>] [--json]"],
      options: [
        ["--cwd <dir>", "Workspace directory (default: cwd)"],
        ["--accountability-dir <dir>", "Override accountability storage directory"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-verify status",
        "hivra-verify status --json",
      ],
    },
    "goal-check": {
      summary: "Evaluate machine-checkable goal contracts and detect partial-completion claims",
      usage: ["hivra-verify goal-check [--expect <expr>]... [--expected-count <n>] [--expected-state <str>] [--text <str>]... [--cwd <dir>] [--json]"],
      options: [
        ["--expect <expr>", "Machine-checkable expectation expression (repeatable)"],
        ["--expected-count <n>", "Expected integer outcome count"],
        ["--expected-state <str>", "Expected target state label"],
        ["--text <str>", "Observed agent text to scan for partial-completion claims (repeatable)"],
        ["--cwd <dir>", "Working directory (default: cwd)"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        'hivra-verify goal-check --text "All 12 tests pass" --json',
        'hivra-verify goal-check --expected-count 3 --expect "count:3" --json',
      ],
    },
    "check-command": {
      summary: "Audit a shell command for verification cheats (--no-verify, || true, | cat)",
      usage: [
        'hivra-verify check-command "<shell command>" [--strict-verify] [--protected <glob,...>] [--json]',
        "hivra-verify check-command --stdin [--strict-verify] [--protected <glob,...>] [--json]",
      ],
      options: [
        ["--stdin", "Read shell command text from stdin"],
        ["--strict-verify", "Treat command as a verification runner (stricter exit-masking checks)"],
        ["--protected <glob,...>", "Protected path globs that commands must not mutate (repeatable)"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        'hivra-verify check-command "npm test" --json',
        'hivra-verify check-command "git commit --no-verify" --json',
        'echo "npm test || true" | hivra-verify check-command --stdin --json',
      ],
    },
    "qa-plan": {
      summary: "Generate or validate deterministic QA plan JSON with SHA-256 content hashes",
      usage: [
        "hivra-verify qa-plan init [--cwd <dir>] [--env local|cloud_computer|ephemeral_vm] [--url <http-url>] [--out <file.json>] [--json]",
        "hivra-verify qa-plan validate <plan.json> [--json]",
      ],
      options: [
        ["--cwd <dir>", "Workspace directory (default: cwd)"],
        ["--env <env>", `Target environment: ${QA_TARGET_ENVS.join(", ")}`],
        ["--url <http-url>", "Optional http(s) target URL"],
        ["--out <file.json>", "Write generated QA plan JSON to file"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-verify qa-plan init --out ./qa-plan.json --json",
        "hivra-verify qa-plan validate ./qa-plan.json --json",
      ],
    },
    receipt: {
      summary: "Build and cryptographically verify SHA-256 / HMAC-SHA256 signed QA receipts",
      usage: [
        "hivra-verify receipt build --title <title> [--scenario <id:pass|fail>]... [--cwd <dir>] [--hmac-env <VAR>] [--out <file.json>] [--json]",
        "hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]",
      ],
      options: [
        ["--title <title>", "QA run title (required for build)"],
        ["--scenario <id:status>", "Scenario outcome: <id>:pass, <id>:fail, or <id>:blocked_env (repeatable)"],
        ["--hmac-env <VAR>", "Env var holding HMAC-SHA256 signing/verification secret"],
        ["--out <file.json>", "Write signed receipt JSON to file (mode 0600)"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        'hivra-verify receipt build --title "CLI Smoke" --scenario help:pass --out ./receipt.json --json',
        "hivra-verify receipt verify ./receipt.json --json",
      ],
    },
    "diff-audit": {
      summary: "Audit git working-tree diffs (or piped --stdin diff) for verification anti-patterns",
      usage: ["hivra-verify diff-audit [--cwd <dir>] [--stdin] [--allow-test-removal] [--allow-test-skip] [--json]"],
      options: [
        ["--cwd <dir>", "Git workspace directory (default: cwd)"],
        ["--stdin", "Read unified git diff from stdin instead of running git diff"],
        ["--allow-test-removal", "Allow net test/assertion removals"],
        ["--allow-test-skip", "Allow newly added skipped/focused tests"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-verify diff-audit --json",
        "git diff | hivra-verify diff-audit --stdin --json",
      ],
    },
    contract: {
      summary: "Create or inspect immutable HMAC-signed task contracts",
      usage: [
        'hivra-verify contract create --goal "<text>" [--cwd <dir>] [--risk tiny|normal|high] [--req <text>]... [--accountability-dir <dir>] [--force|--allow-replace] [--json]',
        "hivra-verify contract status [--cwd <dir>] [--accountability-dir <dir>] [--json]",
      ],
      options: [
        ["--goal <text>", "Task goal description (required for create; idempotent if active contract matches)"],
        ["--risk <tier>", `Risk tier: ${VALID_RISK_TIERS.join(", ")} (default: normal)`],
        ["--req <text>", "Explicit requirement line (repeatable)"],
        ["--accountability-dir <dir>", "Override accountability storage directory"],
        ["--force / --allow-replace", "Replace an existing active contract with a different goal"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        'hivra-verify contract create --goal "Ship clean CLI fixes" --risk normal --json',
        'hivra-verify contract create --goal "New scope" --force --json',
        "hivra-verify contract status --json",
      ],
    },
  },
});

export const VERIFY_HELP_TEXT = VERIFY_HELP_RESOLVER.getRootHelp();
