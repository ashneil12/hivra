#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_PROJECTS = new Set(["hermesos", "hermesos-canary"]);

export function parseCliArgs(argv) {
  const args = {
    project: "hermesos",
    status: false,
    mode: null,
    enable: null,
    blockPath: null,
    blockHeader: null,
    headerValue: null,
    reason: "Emergency zero-day CVE virtual patch",
    apply: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--project") args.project = argv[++i];
    else if (flag === "--status") args.status = true;
    else if (flag === "--mode") args.mode = argv[++i];
    else if (flag === "--enable") args.enable = true;
    else if (flag === "--disable") args.enable = false;
    else if (flag === "--block-path") args.blockPath = argv[++i];
    else if (flag === "--block-header") args.blockHeader = argv[++i];
    else if (flag === "--value") args.headerValue = argv[++i];
    else if (flag === "--reason") args.reason = argv[++i];
    else if (flag === "--apply") args.apply = true;
    else throw new Error(`Unknown flag: ${flag}`);
  }

  if (!ALLOWED_PROJECTS.has(args.project)) {
    throw new Error(`Unsupported project "${args.project}". Allowed: hermesos, hermesos-canary.`);
  }
  return args;
}

export function buildAttackChallengePatch(enabled) {
  if (typeof enabled !== "boolean") {
    throw new Error("--mode attack-challenge requires --enable or --disable.");
  }
  return {
    action: "attackMode.update",
    value: {
      attackModeEnabled: enabled,
    },
  };
}

export function buildBlockPathRule(rawPath, reason) {
  if (!rawPath || typeof rawPath !== "string") {
    throw new Error("--block-path requires a non-empty path.");
  }
  const normalized = rawPath.trim().startsWith("/") ? rawPath.trim() : `/${rawPath.trim()}`;
  if (normalized === "/") {
    throw new Error("Refusing to block root path '/'. Use --mode attack-challenge --enable instead.");
  }
  return {
    action: "rules.insert",
    value: {
      name: `emergency-block-path-${normalized.replace(/[^a-zA-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40)}`,
      description: String(reason || "Emergency zero-day CVE path block").slice(0, 140),
      active: true,
      conditionGroup: [
        {
          conditions: [
            {
              type: "path",
              op: "pre",
              value: normalized,
            },
          ],
        },
      ],
      action: {
        mitigate: {
          action: "deny",
          actionDuration: "1h",
        },
      },
    },
  };
}

export function buildBlockHeaderRule(rawHeader, valueSubstring, reason) {
  if (!rawHeader || typeof rawHeader !== "string" || !/^[A-Za-z0-9-]+$/.test(rawHeader.trim())) {
    throw new Error("--block-header requires a valid HTTP header name.");
  }
  const headerName = rawHeader.trim().toLowerCase();
  const condition = valueSubstring
    ? { type: "header", key: headerName, op: "inc", value: valueSubstring }
    : { type: "header", key: headerName, op: "ex" };

  return {
    action: "rules.insert",
    value: {
      name: `emergency-block-header-${headerName.slice(0, 40)}`,
      description: String(reason || "Emergency zero-day CVE header block").slice(0, 140),
      active: true,
      conditionGroup: [{ conditions: [condition] }],
      action: {
        mitigate: {
          action: "deny",
          actionDuration: "1h",
        },
      },
    },
  };
}

function vercelApiJson(endpoint, options = {}) {
  const cliArgs = ["api", endpoint, "--raw"];
  if (options.method) cliArgs.push("-X", options.method);
  if (options.body) cliArgs.push("--input", "-");
  const out = execFileSync("vercel", cliArgs, {
    encoding: "utf8",
    input: options.body ? JSON.stringify(options.body) : undefined,
    timeout: 30_000,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return JSON.parse(out);
}

function resolveProjectId(projectName) {
  const project = vercelApiJson(`/v9/projects/${projectName}`);
  if (!project?.id) throw new Error(`Could not resolve Vercel project ID for ${projectName}`);
  return project.id;
}

function main() {
  const args = parseCliArgs(process.argv.slice(2));

  if (args.status) {
    const projectId = resolveProjectId(args.project);
    let firewall = null;
    try {
      firewall = vercelApiJson(`/v1/security/firewall/config/active?projectId=${encodeURIComponent(projectId)}`);
    } catch {
      firewall = { active: false, note: "No active custom firewall config yet" };
    }
    const deployments = vercelApiJson(
      `/v6/deployments?projectId=${encodeURIComponent(projectId)}&target=production&state=READY&limit=3`,
    );
    const recent = (deployments?.deployments || []).map((d) => ({
      id: d.uid,
      url: d.url,
      createdAt: new Date(d.createdAt).toISOString(),
      commitSha: d.meta?.githubCommitSha || null,
    }));
    console.log(
      JSON.stringify(
        {
          project: args.project,
          firewallEnabled: Boolean(firewall?.firewallEnabled),
          attackModeEnabled: Boolean(firewall?.attackModeEnabled),
          customRuleCount: Array.isArray(firewall?.rules) ? firewall.rules.length : 0,
          recentReadyProductionDeployments: recent,
        },
        null,
        2,
      ),
    );
    return;
  }

  let patchPayload = null;
  let envFallback = null;

  if (args.mode === "attack-challenge") {
    patchPayload = buildAttackChallengePatch(args.enable);
  } else if (args.blockPath) {
    patchPayload = buildBlockPathRule(args.blockPath, args.reason);
    envFallback = `HIVRA_EMERGENCY_BLOCKED_PATHS=${args.blockPath}`;
  } else if (args.blockHeader) {
    patchPayload = buildBlockHeaderRule(args.blockHeader, args.headerValue, args.reason);
    envFallback = args.headerValue
      ? `HIVRA_EMERGENCY_BLOCKED_HEADERS=${args.blockHeader}=${args.headerValue}`
      : `HIVRA_EMERGENCY_BLOCKED_HEADERS=${args.blockHeader}`;
  } else {
    throw new Error(
      "Specify one action: --status, --mode attack-challenge --enable|--disable, --block-path <path>, or --block-header <name>.",
    );
  }

  if (!args.apply) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          project: args.project,
          endpoint: "/v1/security/firewall/config?projectId=<resolved-at-apply>",
          method: "PATCH",
          payload: patchPayload,
          appProxyFallbackEnv: envFallback,
          hint: "Re-run with --apply to push this edge mitigation live via your authenticated local vercel CLI.",
        },
        null,
        2,
      ),
    );
    return;
  }

  const projectId = resolveProjectId(args.project);
  const result = vercelApiJson(
    `/v1/security/firewall/config?projectId=${encodeURIComponent(projectId)}`,
    { method: "PATCH", body: patchPayload },
  );
  console.log(
    JSON.stringify(
      {
        dryRun: false,
        applied: true,
        project: args.project,
        action: patchPayload.action,
        firewallVersion: result?.active?.version ?? result?.version ?? null,
      },
      null,
      2,
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`Emergency mitigation error: ${err.message}`);
    process.exitCode = 1;
  }
}
