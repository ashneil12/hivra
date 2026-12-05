export type PostureSeverity = "critical" | "high" | "medium" | "low";
export type PostureCheckStatus = "pass" | "fail" | "unknown";
export type PostureGrade = "A" | "B" | "C" | "D" | "F";

export interface HostPostureFacts {
  lastSeenAt: string | null;
  sshPasswordAuthEnabled?: boolean | null;
  sshRootPasswordLoginEnabled?: boolean | null;
  failedSshSignIns24h?: number | null;
  firewallEnabled?: boolean | null;
  publicPorts?: Array<{ port: number; proto?: string; process?: string | null }>;
  pendingSecurityUpdates?: number | null;
  autoSecurityUpdatesEnabled?: boolean | null;
  rebootRequired?: boolean | null;
}

export interface PostureCheck {
  key: string;
  label: string;
  severity: PostureSeverity;
  status: PostureCheckStatus;
  detail: string;
}

export interface HostPostureReport {
  state: "waiting" | "stale" | "scored";
  score: number | null;
  grade: PostureGrade | null;
  checks: PostureCheck[];
}

const WEIGHTS: Record<PostureSeverity, number> = {
  critical: 10,
  high: 5,
  medium: 2,
  low: 1,
};

const CLEARTEXT_PORTS: Record<number, string> = {
  21: "FTP",
  23: "Telnet",
  512: "rexec",
  513: "rlogin",
  514: "rsh",
};

const SENSITIVE_DB_PORTS: Record<number, string> = {
  3306: "MySQL",
  5432: "PostgreSQL",
  6379: "Redis",
  27017: "MongoDB",
};

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const FAILED_SSH_THRESHOLD = 20;

export function gradeFromPostureScore(score: number): PostureGrade {
  if (score >= 90) return "A";
  if (score >= 80) return "B";
  if (score >= 70) return "C";
  if (score >= 60) return "D";
  return "F";
}

export function evaluateHostPosture(
  facts: HostPostureFacts,
  nowMs: number = Date.now(),
): HostPostureReport {
  const checks: PostureCheck[] = [];

  const boolCheck = (
    key: string,
    label: string,
    severity: PostureSeverity,
    val: boolean | null | undefined,
    passWhen: boolean,
    passDetail: string,
    failDetail: string,
  ): PostureCheck => {
    if (typeof val !== "boolean") {
      return { key, label, severity, status: "unknown", detail: "Not reported yet." };
    }
    const ok = val === passWhen;
    return { key, label, severity, status: ok ? "pass" : "fail", detail: ok ? passDetail : failDetail };
  };

  checks.push(
    boolCheck(
      "ssh_password_auth",
      "SSH password authentication",
      "critical",
      facts.sshPasswordAuthEnabled,
      false,
      "SSH password login is disabled.",
      "SSH password authentication is enabled; disable PasswordAuthentication and use keys.",
    ),
  );
  checks.push(
    boolCheck(
      "ssh_root_password",
      "SSH root password login",
      "critical",
      facts.sshRootPasswordLoginEnabled,
      false,
      "Root password login over SSH is disabled.",
      "Root SSH password login is permitted.",
    ),
  );

  if (Array.isArray(facts.publicPorts)) {
    const cleartext = facts.publicPorts.filter((p) => CLEARTEXT_PORTS[p.port]);
    checks.push({
      key: "cleartext_ports",
      label: "Cleartext network services",
      severity: "critical",
      status: cleartext.length === 0 ? "pass" : "fail",
      detail:
        cleartext.length === 0
          ? "No legacy cleartext ports exposed."
          : `Exposed cleartext ports: ${cleartext.map((p) => `${p.port} (${CLEARTEXT_PORTS[p.port]})`).join(", ")}.`,
    });

    const exposedDbs = facts.publicPorts.filter((p) => SENSITIVE_DB_PORTS[p.port]);
    checks.push({
      key: "exposed_databases",
      label: "Database port exposure",
      severity: "critical",
      status: exposedDbs.length === 0 ? "pass" : "fail",
      detail:
        exposedDbs.length === 0
          ? "No database ports listening on public interfaces."
          : `Public database ports detected: ${exposedDbs.map((p) => `${p.port} (${SENSITIVE_DB_PORTS[p.port]})`).join(", ")}.`,
    });
  } else {
    checks.push({ key: "cleartext_ports", label: "Cleartext network services", severity: "critical", status: "unknown", detail: "Not reported yet." });
    checks.push({ key: "exposed_databases", label: "Database port exposure", severity: "critical", status: "unknown", detail: "Not reported yet." });
  }

  checks.push(
    boolCheck(
      "firewall",
      "Host firewall",
      "high",
      facts.firewallEnabled,
      true,
      "Host firewall is active.",
      "No active host firewall detected.",
    ),
  );

  if (typeof facts.failedSshSignIns24h === "number" && Number.isFinite(facts.failedSshSignIns24h) && facts.failedSshSignIns24h >= 0) {
    const ok = facts.failedSshSignIns24h < FAILED_SSH_THRESHOLD;
    checks.push({
      key: "failed_ssh_signins",
      label: "Failed SSH sign-ins (24h)",
      severity: "high",
      status: ok ? "pass" : "fail",
      detail: ok
        ? `${facts.failedSshSignIns24h} failed SSH attempts in the last 24h.`
        : `${facts.failedSshSignIns24h} failed SSH attempts in 24h (threshold ${FAILED_SSH_THRESHOLD}).`,
    });
  } else {
    checks.push({ key: "failed_ssh_signins", label: "Failed SSH sign-ins (24h)", severity: "high", status: "unknown", detail: "Not reported yet." });
  }

  if (typeof facts.pendingSecurityUpdates === "number" && Number.isFinite(facts.pendingSecurityUpdates) && facts.pendingSecurityUpdates >= 0) {
    const ok = facts.pendingSecurityUpdates === 0;
    checks.push({
      key: "security_updates",
      label: "Pending security updates",
      severity: "high",
      status: ok ? "pass" : "fail",
      detail: ok
        ? "No pending OS security updates."
        : `${facts.pendingSecurityUpdates} pending security package update(s).`,
    });
  } else {
    checks.push({ key: "security_updates", label: "Pending security updates", severity: "high", status: "unknown", detail: "Not reported yet." });
  }

  checks.push(
    boolCheck(
      "auto_updates",
      "Automatic security updates",
      "medium",
      facts.autoSecurityUpdatesEnabled,
      true,
      "Unattended security updates are enabled.",
      "Automatic security updates are disabled.",
    ),
  );
  checks.push(
    boolCheck(
      "reboot_required",
      "Pending kernel reboot",
      "medium",
      facts.rebootRequired,
      false,
      "No reboot required.",
      "System reboot is required to finish security updates.",
    ),
  );

  const known = checks.filter((c) => c.status !== "unknown");
  if (known.length === 0 || !facts.lastSeenAt) {
    return { state: "waiting", score: null, grade: null, checks };
  }

  const lastSeenMs = Date.parse(facts.lastSeenAt);
  if (!Number.isFinite(lastSeenMs) || nowMs - lastSeenMs > STALE_AFTER_MS) {
    return { state: "stale", score: null, grade: null, checks };
  }

  if (known.length < 3) {
    return { state: "waiting", score: null, grade: null, checks };
  }

  let possible = 0;
  let lost = 0;
  for (const check of known) {
    possible += WEIGHTS[check.severity];
    if (check.status === "fail") lost += WEIGHTS[check.severity];
  }
  const score = possible === 0 ? 0 : Math.round((100 * (possible - lost)) / possible);
  return {
    state: "scored",
    score,
    grade: gradeFromPostureScore(score),
    checks,
  };
}
