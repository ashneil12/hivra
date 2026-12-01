import { ENTRY_PLAN_PRICE, ENTRY_PLAN_SIZE } from "@/lib/blog/plan-facts";

export const PERMISSIONS_FACTS = {
  lastVerified: "2026-10-05",
  sources: {
    claudeModes: {
      label: "Anthropic Claude Code permission modes",
      url: "https://code.claude.com/docs/en/permission-modes",
    },
    claudeHeadless: {
      label: "Anthropic Claude Code headless docs",
      url: "https://code.claude.com/docs/en/headless",
    },
    claudeDevcontainer: {
      label: "Anthropic Claude Code dev containers",
      url: "https://code.claude.com/docs/en/devcontainer",
    },
    codexCli: {
      label: "OpenAI Codex CLI reference",
      url: "https://developers.openai.com/codex/cli/reference/",
    },
  },
} as const;

export const PERMISSIONS_AGENTS = ["claude-code", "codex"] as const;
export type PermissionsAgent = (typeof PERMISSIONS_AGENTS)[number];

export const PERMISSIONS_MODES = ["skip-permissions", "limited", "sandbox-default"] as const;
export type PermissionsMode = (typeof PERMISSIONS_MODES)[number];

export const PERMISSIONS_HOSTS = ["laptop", "container", "separate-vm"] as const;
export type PermissionsHost = (typeof PERMISSIONS_HOSTS)[number];

export const PERMISSIONS_REPO_TRUST = ["own-only", "mixed-oss", "untrusted"] as const;
export type PermissionsRepoTrust = (typeof PERMISSIONS_REPO_TRUST)[number];

export const PERMISSIONS_CRED_KEYS = ["ssh", "gh", "cloud", "env", "browser"] as const;
export type PermissionsCredKey = (typeof PERMISSIONS_CRED_KEYS)[number];

export interface PermissionsInput {
  agent: PermissionsAgent;
  mode: PermissionsMode;
  host: PermissionsHost;
  repoTrust: PermissionsRepoTrust;
  creds: PermissionsCredKey[];
}

export const PERMISSIONS_DEFAULTS: PermissionsInput = {
  agent: "claude-code",
  mode: "skip-permissions",
  host: "laptop",
  repoTrust: "mixed-oss",
  creds: ["ssh", "gh", "env"],
};

export const PERMISSIONS_AGENT_OPTIONS: readonly { value: PermissionsAgent; label: string }[] = [
  { value: "claude-code", label: "Claude Code (--dangerously-skip-permissions)" },
  { value: "codex", label: "Codex CLI (--dangerously-bypass-approvals-and-sandbox)" },
];

export const PERMISSIONS_MODE_OPTIONS: readonly { value: PermissionsMode; label: string }[] = [
  { value: "skip-permissions", label: "Full bypass (skip permissions / sandbox)" },
  { value: "limited", label: "Limited (no Bash or workspace-write sandbox)" },
  { value: "sandbox-default", label: "Interactive prompts / read-only sandbox" },
];

export const PERMISSIONS_HOST_OPTIONS: readonly { value: PermissionsHost; label: string }[] = [
  { value: "laptop", label: "My daily laptop" },
  { value: "container", label: "Local Docker or dev container" },
  { value: "separate-vm", label: "Separate VM or dedicated agent computer" },
];

export const PERMISSIONS_REPO_OPTIONS: readonly { value: PermissionsRepoTrust; label: string }[] = [
  { value: "own-only", label: "Only my own private repos" },
  { value: "mixed-oss", label: "My repos plus third-party packages and PRs" },
  { value: "untrusted", label: "Untrusted repos, issues or arbitrary web content" },
];

export const PERMISSIONS_CRED_OPTIONS: readonly { key: PermissionsCredKey; label: string }[] = [
  { key: "ssh", label: "SSH keys (~/.ssh)" },
  { key: "gh", label: "GitHub CLI / broad git token" },
  { key: "cloud", label: "Cloud CLI logins (AWS, GCP, Vercel, Terraform)" },
  { key: "env", label: ".env files with API or database secrets" },
  { key: "browser", label: "Signed-in personal browser profile" },
];

export type RiskLevel = "high" | "moderate" | "lower";

export interface RiskFinding {
  id: string;
  severity: "high" | "moderate";
  title: string;
  detail: string;
  fix: string;
}

export interface PermissionsCta {
  tone: "soft" | "bridge";
  body: string;
  linkLabel?: string;
  href?: string;
}

export interface PermissionsResult {
  level: RiskLevel;
  levelLabel: string;
  verdict: string;
  findings: RiskFinding[];
  configTitle: string;
  starterConfig: string;
  agentPrompt: string;
  cta: PermissionsCta;
}

export function buildStarterConfig(input: PermissionsInput): { title: string; content: string } {
  if (input.agent === "codex") {
    const sandboxFlag = input.mode === "sandbox-default" ? "read-only" : "workspace-write";
    return {
      title: "Safer Codex CLI command (replaces bypass flag)",
      content: [
        `# Keep Codex inside its sandbox instead of --dangerously-bypass-approvals-and-sandbox`,
        `codex exec --sandbox ${sandboxFlag} "Review the diff and run the test suite"`,
      ].join("\n"),
    };
  }

  const deny = [
    "Read(.env)",
    "Read(.env.*)",
    "Read(~/.ssh/**)",
    "Read(~/.aws/**)",
    "Bash(rm -rf *)",
    "Bash(git push --force*)",
    "Bash(curl * | sh*)",
  ];
  if (input.mode === "limited") {
    deny.push("Bash(*)");
  }

  const settings = {
    permissions: {
      allow: ["Read", "Glob", "Grep", "Bash(git status)", "Bash(git diff*)", "Bash(npm test*)"],
      deny,
    },
  };

  return {
    title: "Starter .claude/settings.json (narrower than full bypass)",
    content: JSON.stringify(settings, null, 2),
  };
}

export function ctaForPermissionsResult(input: PermissionsInput, level: RiskLevel): PermissionsCta {
  const href = input.agent === "codex" ? "/sign-up?agentType=codex" : "/sign-up?agentType=claude-code";
  const linkLabel = input.agent === "codex" ? "Run Codex on Hivra" : "Run Claude Code on Hivra";

  if (input.host === "separate-vm" && level === "lower") {
    return {
      tone: "soft",
      body:
        "You already keep the agent off your daily laptop with a tight credential scope. Keep using repository-scoped tokens and avoid putting production keys on the machine.",
    };
  }

  return {
    tone: "bridge",
    body: `If you want unattended runs off your daily laptop, Hivra gives each agent its own VM from ${ENTRY_PLAN_PRICE} a month for ${ENTRY_PLAN_SIZE}. By default Hivra Chat runs Claude Code with --dangerously-skip-permissions and Codex with --dangerously-bypass-approvals-and-sandbox, and the Manage tab lets you narrow both to Limited or Read-only. Anything you sign in to on that computer stays reachable, so use scoped tokens and keep production keys off it.`,
    linkLabel,
    href,
  };
}

export function evaluatePermissionsRisk(input: PermissionsInput): PermissionsResult {
  const findings: RiskFinding[] = [];
  const bypass = input.mode === "skip-permissions";
  const hasCred = (k: PermissionsCredKey) => input.creds.includes(k);

  if (bypass && input.host === "laptop") {
    findings.push({
      id: "laptop-bypass",
      severity: "high",
      title: "Full bypass runs directly on your daily machine",
      detail:
        "No approval prompt stands between a bad command and your home directory. Every file your user account can read or delete is in reach.",
      fix: "Drop the bypass flag on your laptop and use an explicit allow/deny ruleset or move unattended runs to a separate VM.",
    });
  }

  if (bypass && input.repoTrust === "untrusted") {
    findings.push({
      id: "untrusted-prompt-injection",
      severity: "high",
      title: "Untrusted input can trigger shell commands without confirmation",
      detail:
        "A prompt injection hidden in a README, issue or dependency can run commands silently whenever bypass mode is active.",
      fix: "Never run bypass mode against untrusted repos. Use read-only or interactive approvals on a disposable machine with zero personal credentials.",
    });
  } else if (bypass && input.repoTrust === "mixed-oss") {
    findings.push({
      id: "mixed-oss-bypass",
      severity: "moderate",
      title: "Third-party code and PRs run with no confirmation step",
      detail:
        "External PRs, test scripts and package hooks can execute with the same shell rights as the agent.",
      fix: "Run inside a separate VM or container with repo-scoped tokens instead of your full personal environment.",
    });
  }

  if (hasCred("cloud")) {
    findings.push({
      id: "cloud-creds",
      severity: "high",
      title: "Cloud CLI credentials are in reach",
      detail:
        "Signed-in AWS, GCP, Vercel or Terraform profiles let a stray command mutate or delete live infrastructure, even from a container if mounted.",
      fix: "Keep cloud production credentials off the machine where unattended agents run. Use read-only or staging-only tokens when needed.",
    });
  }

  if (hasCred("ssh") || hasCred("gh")) {
    findings.push({
      id: "git-ssh-keys",
      severity: bypass ? "high" : "moderate",
      title: "SSH keys or broad git tokens can push and read other repos",
      detail:
        "A personal ~/.ssh key or wide gh token gives the agent access to every repository your account touches, not just the current project.",
      fix: "Use a fine-grained token scoped to one repository instead of mounting ~/.ssh or a broad personal token.",
    });
  }

  if (hasCred("env")) {
    findings.push({
      id: "env-secrets",
      severity: "moderate",
      title: ".env files expose API keys and database URLs",
      detail:
        "Any tool that reads files or prints environment variables can leak local .env secrets into logs or outbound requests.",
      fix: "Block .env reads in settings.json and use disposable local or staging secrets during agent runs.",
    });
  }

  if (hasCred("browser") && input.host === "laptop") {
    findings.push({
      id: "browser-profile",
      severity: "high",
      title: "Personal browser sessions sit on the same machine",
      detail:
        "Cookie stores, password managers and signed-in tabs live under the same local user profile on a daily laptop.",
      fix: "Keep unattended agents off the machine holding your personal browser profile.",
    });
  }

  if (input.host === "container" && bypass) {
    findings.push({
      id: "container-exfil",
      severity: "moderate",
      title: "A dev container still exposes whatever you mount into it",
      detail:
        "Anthropic notes that with skip-permissions enabled, a malicious project inside a dev container can still exfiltrate accessible files, including credentials inside ~/.claude.",
      fix: "Mount only the single repo folder, avoid mounting ~/.ssh or cloud configs, and stick to trusted repositories.",
    });
  }

  const highCount = findings.filter((f) => f.severity === "high").length;
  let level: RiskLevel = "lower";
  if (highCount >= 2 || (bypass && input.host === "laptop" && findings.length >= 2)) {
    level = "high";
  } else if (highCount === 1 || findings.length >= 2) {
    level = "moderate";
  }

  const levelLabel =
    level === "high" ? "High blast radius" : level === "moderate" ? "Moderate exposure" : "Lower exposure";

  const verdict =
    level === "high"
      ? "Do not leave this setup running unattended. One bad command or prompt injection can reach real credentials or your daily machine."
      : level === "moderate"
        ? "Usable on trusted repos, but tighten the credential scope before running without prompts."
        : "Your boundary is reasonably contained. Keep credentials scoped to one repo and review diffs before pushing.";

  const { title: configTitle, content: starterConfig } = buildStarterConfig(input);
  const agentPrompt = [
    "Before editing code, inspect this workspace for secret and blast-radius risks:",
    "1. List any .env files, private keys, or credential configs present in the repo directory (do not print secret values).",
    "2. Check git remotes and tell me which branch pushes would target.",
    "3. Suggest the narrowest allow/deny rules needed for running tests here.",
  ].join("\n");

  return {
    level,
    levelLabel,
    verdict,
    findings,
    configTitle,
    starterConfig,
    agentPrompt,
    cta: ctaForPermissionsResult(input, level),
  };
}

export function formatPermissionsSummary(
  input: PermissionsInput,
  result: PermissionsResult,
  shareUrl: string,
): string {
  const topFixes = result.findings.slice(0, 3).map((f) => `- ${f.title}: ${f.fix}`);
  return [
    `Permissions check (${input.agent}, ${input.mode} on ${input.host}): ${result.levelLabel}`,
    result.verdict,
    ...topFixes,
    shareUrl,
  ].join("\n");
}
