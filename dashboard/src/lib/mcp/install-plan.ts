export const INSTALL_TARGETS = [
  "self_host_vps",
  "self_host_local",
  "connect_ubuntu_host",
  "connect_proxmox_host",
  "enable_spare_laptop_host",
] as const;

export type InstallTarget = (typeof INSTALL_TARGETS)[number];

export interface InstallPlanAnswers {
  target?: string;
  ssh?: string;
  domain?: string;
  autoHttps?: boolean;
  tunnel?: boolean;
  dir?: string;
  port?: number;
}

export interface InstallQuestion {
  id: string;
  question: string;
  options?: Array<{ value: string; label: string; description: string }>;
}

export interface InstallStep {
  title: string;
  kind: "run" | "tool" | "confirm_run";
  command?: string;
  tool?: string;
  note?: string;
}

export interface InstallPlanResult {
  ready: boolean;
  release: { version: string; image: string };
  answers: Record<string, unknown>;
  problems?: string[];
  questions?: InstallQuestion[];
  steps?: InstallStep[];
  next: string;
}

const DOMAIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const SSH_TARGET_PATTERN = /^(?:[a-zA-Z0-9._-]+@)?[a-zA-Z0-9._:-]{1,253}$/;
const SAFE_DIR_PATTERN = /^[A-Za-z0-9._/~-]{1,160}$/;

function sanitizeDomain(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let cleaned = value.trim().toLowerCase();
  if (cleaned.startsWith("https://")) cleaned = cleaned.slice(8);
  if (cleaned.startsWith("http://")) cleaned = cleaned.slice(7);
  const slash = cleaned.indexOf("/");
  if (slash >= 0) cleaned = cleaned.slice(0, slash);
  while (cleaned.endsWith(".")) cleaned = cleaned.slice(0, -1);
  return DOMAIN_PATTERN.test(cleaned) ? cleaned : null;
}

function sanitizeSsh(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || !SSH_TARGET_PATTERN.test(trimmed)) return null;
  if (trimmed.startsWith("-")) return null;
  return trimmed;
}

function sanitizeDir(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed && SAFE_DIR_PATTERN.test(trimmed) ? trimmed : null;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function planInstall(
  rawAnswers: InstallPlanAnswers = {},
  release = { version: "latest", image: "ghcr.io/ashneil12/hivra:latest" },
): InstallPlanResult {
  const problems: string[] = [];
  const target = INSTALL_TARGETS.includes(rawAnswers.target as InstallTarget)
    ? (rawAnswers.target as InstallTarget)
    : null;

  if (rawAnswers.target && !target) {
    problems.push(`target must be one of: ${INSTALL_TARGETS.join(", ")}.`);
  }

  const ssh = rawAnswers.ssh ? sanitizeSsh(rawAnswers.ssh) : null;
  if (rawAnswers.ssh && !ssh) {
    problems.push("ssh must be user@host or a Host alias from ~/.ssh/config (no flags or shell characters).");
  }

  const domain = rawAnswers.domain ? sanitizeDomain(rawAnswers.domain) : null;
  if (rawAnswers.domain && !domain) {
    problems.push("domain must be a valid FQDN like panel.example.com (no path or credentials).");
  }

  const dir = rawAnswers.dir ? sanitizeDir(rawAnswers.dir) : null;
  if (rawAnswers.dir && !dir) {
    problems.push("dir contains unsupported characters.");
  }

  const port =
    typeof rawAnswers.port === "number" && Number.isInteger(rawAnswers.port) && rawAnswers.port >= 1 && rawAnswers.port <= 65535
      ? rawAnswers.port
      : 3000;
  const autoHttps = rawAnswers.autoHttps === true;
  const tunnel = rawAnswers.tunnel === true;

  const questions: InstallQuestion[] = [];
  if (!target) {
    questions.push({
      id: "target",
      question: "What would you like to set up with Hivra?",
      options: [
        { value: "self_host_vps", label: "Self-host Hivra on a Linux server", description: "Install the open-source Hivra Docker stack on a VPS over your SSH." },
        { value: "self_host_local", label: "Try self-hosted Hivra locally", description: "Run Hivra on this Mac or Linux machine via Docker on 127.0.0.1." },
        { value: "enable_spare_laptop_host", label: "Turn a spare laptop into a Hivra Host", description: "Install @hivra/cli and enable outbound-only Host Mode." },
        { value: "connect_ubuntu_host", label: "Connect an Ubuntu server", description: "Prepare an Ubuntu host for isolated Hivra Linux Sandboxes." },
        { value: "connect_proxmox_host", label: "Connect a Proxmox VE server", description: "Run full KVM agent computers on your own Proxmox host." },
      ],
    });
  } else if (target === "self_host_vps") {
    if (!ssh) {
      questions.push({
        id: "ssh",
        question: "Which SSH host should we install Hivra on? (e.g. root@server.example.com or an ~/.ssh/config alias)",
      });
    }
    if (!domain && !autoHttps && !tunnel) {
      questions.push({
        id: "domain",
        question: "What domain will point to this Hivra server? (Or choose autoHttps: true for zero-domain sslip.io HTTPS, or tunnel: true for Cloudflare Tunnel.)",
      });
    }
  }

  const answers: Record<string, unknown> = {};
  if (target) answers.target = target;
  if (ssh) answers.ssh = ssh;
  if (domain) answers.domain = domain;
  if (autoHttps) answers.autoHttps = true;
  if (tunnel) answers.tunnel = true;
  if (dir) answers.dir = dir;
  if (target === "self_host_local") answers.port = port;

  if (questions.length > 0 || problems.length > 0) {
    return {
      ready: false,
      release,
      answers,
      ...(problems.length > 0 ? { problems } : {}),
      questions,
      next: "Ask the user the open questions, then call plan_install again with every answer collected so far.",
    };
  }

  const steps: InstallStep[] = [];
  if (target === "self_host_local") {
    steps.push({
      title: "Check local machine prerequisites (read-only)",
      kind: "run",
      command: `curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --check --port ${port}`,
    });
    steps.push({
      title: "Evaluate preflight report",
      kind: "tool",
      tool: "check_server_report",
    });
    steps.push({
      title: "Install self-hosted Hivra locally (confirm with user first)",
      kind: "confirm_run",
      command: `curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --local --port ${port} --yes`,
      note: "Show this command to the user and wait for explicit approval before executing.",
    });
  } else if (target === "self_host_vps" && ssh) {
    const sshCmd = `ssh ${shellQuote(ssh)}`;
    steps.push({
      title: "Inspect remote Linux server (read-only)",
      kind: "run",
      command: `${sshCmd} 'curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- --check'`,
    });
    steps.push({
      title: "Evaluate server preflight report",
      kind: "tool",
      tool: "check_server_report",
    });
    if (domain && !tunnel) {
      steps.push({
        title: "Verify public DNS and ports 80/443",
        kind: "tool",
        tool: "check_domain_and_ports",
      });
    }
    const flags: string[] = ["--yes"];
    if (dir) flags.push("--dir", shellQuote(dir));
    if (domain) flags.push("--domain", shellQuote(domain));
    else if (autoHttps) flags.push("--auto-https");
    if (tunnel) {
      flags.push("--tunnel-token", "<PASTE_TOKEN_IN_YOUR_OWN_TERMINAL>");
    }
    const remoteCmd = `curl -fsSL https://raw.githubusercontent.com/hivra-cloud/hivra/main/self-host/install.sh | bash -s -- ${flags.join(" ")}`;
    steps.push({
      title: "Install Hivra self-host stack (confirm with user first)",
      kind: "confirm_run",
      command: `${sshCmd} ${shellQuote(remoteCmd)}`,
      note: tunnel
        ? "Never paste the Cloudflare Tunnel token into chat. Have the user run this command directly in their own terminal."
        : "Show this command to the user and wait for explicit approval before executing. Report the final URL and setup code.",
    });
    if (domain) {
      steps.push({
        title: "Verify live panel health over HTTPS",
        kind: "tool",
        tool: "check_panel_health",
      });
    }
  } else if (target === "enable_spare_laptop_host") {
    steps.push({
      title: "Inspect local capabilities with the Hivra CLI",
      kind: "confirm_run",
      command: "hivra doctor",
      note: "Install the CLI from the public repository first: https://github.com/hivra-cloud/hivra/tree/main/services/hivra-cli#install-from-source",
    });
    steps.push({
      title: "Enable outbound-only Host Mode",
      kind: "confirm_run",
      command: "hivra host enable --lid-closed",
      note: "Have the user sign in via browser PKCE when prompted; never pass tokens through chat.",
    });
  } else if (target === "connect_ubuntu_host" || target === "connect_proxmox_host") {
    steps.push({
      title: "Sign in to your Hivra dashboard and open Infrastructure",
      kind: "confirm_run",
      command: "hivra login",
      note: "From Dashboard > Infrastructure, generate a one-time enrollment command for your Ubuntu or Proxmox host.",
    });
  }

  return {
    ready: true,
    release,
    answers,
    steps,
    next: "Execute each step in order. Always confirm 'confirm_run' steps with the user first and never handle passwords, private keys, or tokens.",
  };
}
