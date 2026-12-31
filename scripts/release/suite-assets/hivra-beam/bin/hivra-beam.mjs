#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  attachEpipeHandlers,
  createHelpResolver,
  formatActionableError,
  formatRootHelp,
  hasJsonFlagBeforeDashDash,
  OSS_CLOUD_FOOTER,
  readBoundedRegularFile,
  readBoundedStdin,
} from "../services/hivra-cli/src/cli-ergonomics.mjs";

const POLICY_TIERS_HELP = "observe|workspace-coop|fleet-operator";

const BEAM_HELP_RESOLVER = createHelpResolver({
  bin: "hivra-beam",
  aliases: { status: "inspect" },
  rootHelp: formatRootHelp({
    title: "hivra-beam - Secret-safe session move engine, portable bundles, project sync, and PTY session bridge CLI",
    usage: [
      "hivra-beam inspect [--cwd <dir>] [--runtime auto|claude-code|codex] [--home <dir>] [--json]  (alias: status)",
      "hivra-beam pack [--cwd <dir>] [--out <file>] [--runtime auto|claude-code|codex] [--dry-run] [--json]",
      "hivra-beam unpack <bundle-file|--stdin> [--json]",
      "hivra-beam bundle export --workspace <dir> [--name <label>] [--out <file.zip>] [--secret-key <KEY,...>] [--json]",
      "hivra-beam bundle import --bundle <file.zip> --target <dir> [--dry-run] [--yes|--force] [--json]",
      "hivra-beam sync plan --slug <slug> --alpha <dir> --peer <user@host:/path> [--mode two-way-safe|two-way-resolved|one-way-replica] [--json]",
      "hivra-beam policy [show | set <observe|workspace-coop|fleet-operator>] [--home <dir>] [--json]",
      "hivra-beam <command> --help",
      "hivra-beam --version [--json]",
    ],
    commands: [
      ["inspect", "Inspect workspace git state, excluded secret paths, Mutagen status, and session daemon health"],
      ["pack", "Build a secret-scrubbed gzipped session move bundle (optional --out file with mode 0600 or --dry-run)"],
      ["unpack", "Inspect a saved move bundle from a file or --stdin without executing code"],
      ["bundle", "Export or verify-and-import SHA-256-checked portable workspace ZIP bundles"],
      ["sync", "Plan validated Mutagen remote project sync commands (blocks bare local targets)"],
      ["policy", "Read or update the local agent permission tier (observe, workspace-coop, fleet-operator)"],
    ],
    examples: [
      "hivra-beam inspect --cwd . --json",
      "hivra-beam pack --cwd . --out ./move.b64 --dry-run --json",
      "hivra-beam policy set observe --json",
    ],
    notes: [
      "Go PTY session daemon (services/hivra-sessiond, requires Go 1.24+):",
      "  cd services/hivra-sessiond && go test ./... && go build -o bin/hivra-sessiond ./cmd/hivra-sessiond",
    ],
    footer: OSS_CLOUD_FOOTER,
  }),
  subcommands: {
    inspect: {
      summary: "Inspect workspace git state, excluded secret paths, Mutagen status, and session daemon health",
      usage: ["hivra-beam inspect [--cwd <dir>] [--runtime auto|claude-code|codex] [--home <dir>] [--json]"],
      options: [
        ["--cwd <dir>", "Workspace directory to inspect (default: cwd)"],
        ["--runtime <rt>", "Runtime hint: auto, claude-code, or codex"],
        ["--home <dir>", "Override home directory"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam inspect --json",
        "hivra-beam inspect --cwd ./my-repo --runtime claude-code --json",
      ],
    },
    pack: {
      summary: "Build a secret-scrubbed gzipped session move bundle",
      usage: ["hivra-beam pack [--cwd <dir>] [--out <file>] [--runtime auto|claude-code|codex] [--move-id <id>] [--summary <text>] [--dry-run] [--json]"],
      options: [
        ["--cwd <dir>", "Workspace directory to package (default: cwd)"],
        ["--out <file>", "Write base64 gzipped bundle to file (mode 0600)"],
        ["--runtime <rt>", "Runtime hint: auto, claude-code, or codex"],
        ["--move-id <id>", "Custom move ID (4-128 alphanumeric/-/_ chars)"],
        ["--summary <text>", "Optional handoff summary note"],
        ["--dry-run", "Compute bundle metadata without writing --out file"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam pack --cwd . --out ./move.b64 --json",
        "hivra-beam pack --cwd . --out ./move.b64 --dry-run --json",
      ],
    },
    unpack: {
      summary: "Inspect a saved move bundle from file or stdin without applying changes",
      usage: [
        "hivra-beam unpack <bundle-file> [--json]",
        "hivra-beam unpack --stdin [--json]",
      ],
      options: [
        ["--stdin", "Read base64 move bundle from stdin instead of a file"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam unpack ./move.b64 --json",
        "cat ./move.b64 | hivra-beam unpack --stdin --json",
      ],
    },
    bundle: {
      summary: "Export or verify-and-import SHA-256-checked portable workspace ZIP bundles",
      usage: [
        "hivra-beam bundle export --workspace <dir> [--name <label>] [--out <file.zip>] [--secret-key <KEY,...>] [--json]",
        "hivra-beam bundle import --bundle <file.zip> --target <dir> [--dry-run] [--yes|--force] [--json]",
      ],
      options: [
        ["--workspace <dir>", "Source workspace directory (bundle export)"],
        ["--out <file.zip>", "Output archive path (bundle export)"],
        ["--bundle <file.zip>", "Input archive path (bundle import)"],
        ["--target <dir>", "Target extraction directory (bundle import)"],
        ["--dry-run", "Preview import target without writing files"],
        ["--yes / --force", "Confirm non-interactive overwrite when importing into existing dir"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam bundle export --workspace . --out ./workspace.zip --json",
        "hivra-beam bundle import --bundle ./workspace.zip --target ./restored --dry-run --json",
        "hivra-beam bundle import --bundle ./workspace.zip --target ./restored --yes --json",
      ],
    },
    sync: {
      summary: "Plan validated Mutagen remote project sync commands",
      usage: ["hivra-beam sync plan --slug <slug> --alpha <dir> --peer <user@host:/path> [--mode two-way-safe|two-way-resolved|one-way-replica] [--workspace-root <dir>] [--json]"],
      options: [
        ["--slug <slug>", "Unique project sync slug"],
        ["--alpha <dir>", "Local source workspace directory"],
        ["--peer <spec>", "Remote SSH peer target (user@host:/path)"],
        ["--mode <mode>", "Sync mode: two-way-safe (default), two-way-resolved, or one-way-replica"],
        ["--workspace-root <dir>", "Optional allowed root jail for --alpha"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam sync plan --slug demo --alpha . --peer dev@box.example:/srv/demo --json",
        "hivra-beam sync plan --slug demo --alpha . --peer dev@box.example:/srv/demo --mode one-way-replica --json",
      ],
    },
    policy: {
      summary: "Read or update the local agent permission tier",
      usage: [
        "hivra-beam policy show [--home <dir>] [--json]",
        `hivra-beam policy set <${POLICY_TIERS_HELP}> [--home <dir>] [--json]`,
      ],
      options: [
        ["--home <dir>", "Override home directory"],
        ["--json", "Output structured JSON envelope"],
      ],
      examples: [
        "hivra-beam policy show --json",
        "hivra-beam policy set observe --json",
      ],
    },
  },
});

export const BEAM_HELP_TEXT = BEAM_HELP_RESOLVER.getRootHelp();

const VALUE_FLAGS = new Set([
  "cwd",
  "runtime",
  "home",
  "out",
  "move-id",
  "summary",
  "workspace",
  "name",
  "secret-key",
  "bundle",
  "target",
  "slug",
  "alpha",
  "peer",
  "mode",
  "workspace-root",
  "peer-index",
]);

const FREE_TEXT_FLAGS = new Set(["summary", "name"]);
const BOOLEAN_FLAGS = new Set(["json", "help", "version", "dry-run", "yes", "force", "stdin"]);

const VALID_RUNTIMES = new Set(["auto", "claude-code", "claude", "codex"]);

function readBeamVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // Fall back when run outside staged package layout.
  }
  return "0.1.0";
}

export function parseBeamArgs(argv) {
  const positionals = [];
  const flags = Object.create(null);
  let afterDoubleDash = false;
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-") && token.length > 1) {
        throw new Error(`Unknown flag "${token}". Run "hivra-beam --help" for usage.`);
      }
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf("=");
    const key = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      if (eqIdx >= 0) {
        throw new Error(`Flag "--${key}" does not take a value.`);
      }
      flags[key] = true;
      continue;
    }
    if (VALUE_FLAGS.has(key)) {
      const value = eqIdx >= 0 ? token.slice(eqIdx + 1) : argv[i + 1];
      const looksLikeFlag =
        eqIdx < 0 &&
        typeof value === "string" &&
        (FREE_TEXT_FLAGS.has(key)
          ? value === "-h" || value === "-v" || /^--[a-zA-Z][a-zA-Z0-9-]*$/.test(value)
          : value.startsWith("-"));
      if (value === undefined || value.trim() === "" || looksLikeFlag) {
        throw new Error(`Missing or empty value for "--${key}". Run "hivra-beam --help" for usage.`);
      }
      if (eqIdx < 0) i += 1;
      flags[key] = value;
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-beam --help" for usage.`);
  }
  return { positionals, flags };
}

function writeOut(stdout, json, payload, lines) {
  if (json) {
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdout.write(`${lines.join("\n")}\n`);
  }
}

function writeErr(stdout, stderr, json, cmd, message) {
  try {
    if (json) {
      stdout.write(`${JSON.stringify({ ok: false, command: cmd, error: message }, null, 2)}\n`);
    } else {
      stderr.write(`Error: ${message}\n`);
    }
  } catch {
    if (json) {
      try {
        stderr.write(`Error: ${message}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
    }
  }
}

export async function runBeamCli(
  argv,
  { stdin = process.stdin, stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = hasJsonFlagBeforeDashDash(argv);
  let parsed;
  try {
    parsed = parseBeamArgs(argv);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, wantsJson, "parse", message);
    return 2;
  }

  const { positionals, flags } = parsed;
  const rawCmd = positionals[0] || "help";
  const aliasMap = { status: "inspect" };
  const cmd = aliasMap[rawCmd] || rawCmd;
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readBeamVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-beam", version } }, [
      `hivra-beam v${version}`,
    ]);
    return 0;
  }

  const writeHelpText = (text) => {
    const clean = text.endsWith("\n") ? text.slice(0, -1) : text;
    if (json) {
      stdout.write(`${JSON.stringify({ ok: true, help: clean })}\n`);
    } else {
      stdout.write(`${clean}\n`);
    }
  };

  if (flags.help || cmd === "help") {
    if (cmd === "help" && positionals[1]) {
      const subHelp = BEAM_HELP_RESOLVER.getSubcommandHelp(positionals[1], positionals[2]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, "help", `Unknown command "${positionals[1]}". Run "hivra-beam --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    if (flags.help && positionals[0] && cmd !== "help") {
      const subHelp = BEAM_HELP_RESOLVER.getSubcommandHelp(positionals[0], positionals[1]);
      if (!subHelp) {
        writeErr(stdout, stderr, json, cmd, `Unknown command "${positionals[0]}". Run "hivra-beam --help" for usage.`);
        return 2;
      }
      writeHelpText(subHelp);
      return 0;
    }
    writeHelpText(BEAM_HELP_TEXT);
    return 0;
  }

  try {
    const homeDir = flags.home !== undefined ? path.resolve(String(flags.home)) : os.homedir();

    if (cmd === "inspect") {
      const { detectRuntimeForMove, packageWorkspace } = await import("../services/hivra-cli/src/move-engine.mjs");
      const { detectMutagen } = await import("../services/hivra-cli/src/project-sync.mjs");
      const {
        checkSessionDaemonHealth,
        readAgentPolicy,
        resolveSessionSocketPath,
      } = await import("../services/hivra-cli/src/session-bridge.mjs");
      if (positionals.length > 1) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`,
            "hivra-beam inspect --cwd . --json",
          ),
        );
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const rawRuntime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "auto";
      if (!VALID_RUNTIMES.has(rawRuntime)) {
        throw new Error(
          formatActionableError(
            `Invalid --runtime "${rawRuntime}". Expected one of: auto, claude-code, codex.`,
            "hivra-beam inspect --runtime claude-code --json",
          ),
        );
      }
      const workspace = packageWorkspace({ cwd });
      const runtime = detectRuntimeForMove({ runtime: rawRuntime, cwd, homeDir });
      const policy = readAgentPolicy({ homeDir, env });
      const socketPath = resolveSessionSocketPath({ homeDir, env });
      const sessionDaemon = await checkSessionDaemonHealth({ socketPath, homeDir, env, timeoutMs: 250 });
      const mutagen = detectMutagen();

      const data = {
        cwd: workspace.cwd,
        repoName: workspace.repoName,
        isGit: workspace.isGit,
        gitBranch: workspace.gitBranch,
        gitHeadSha: workspace.gitHeadSha,
        detectedRuntime: runtime,
        changedFilesCount: workspace.changedFiles.length,
        untrackedFilesCount: workspace.untrackedFiles.length,
        baselineFilesCount: workspace.headFiles.length,
        excludedSecretPaths: workspace.excludedSecretPaths,
        redactedSecretMatches: workspace.redactedSecretMatches,
        policy,
        sessionDaemon,
        mutagen,
      };
      const lines = [
        `Workspace: ${workspace.repoName} (${workspace.cwd})`,
        `  Git:            ${workspace.isGit ? `${workspace.gitBranch || "detached"} @ ${workspace.gitHeadSha ? workspace.gitHeadSha.slice(0, 12) : "unborn"}` : "non-git directory"}`,
        `  Runtime:        ${runtime}`,
        `  Packaged files: ${workspace.headFiles.length} baseline, ${workspace.untrackedFiles.length} untracked, ${workspace.changedFiles.length} changed`,
        `  Secrets guard:  ${workspace.excludedSecretPaths.length} path(s) excluded, ${workspace.redactedSecretMatches} inline match(es) redacted`,
        `  Policy tier:    ${policy.tier} (${policy.exists ? "configured" : "default read-only"})`,
        `  Session daemon: ${sessionDaemon.running ? `running (${sessionDaemon.socketPath})` : `not running (${sessionDaemon.socketPath})`}`,
        `  Mutagen sync:   ${mutagen.installed ? `installed (${mutagen.version})` : "not installed"}`,
      ];
      writeOut(stdout, json, { ok: true, command: "inspect", data }, lines);
      return 0;
    }

    if (cmd === "pack") {
      const {
        buildMoveBundle,
        detectRuntimeForMove,
        packageWorkspace,
      } = await import("../services/hivra-cli/src/move-engine.mjs");
      if (positionals.length > 1) {
        throw new Error(
          formatActionableError(
            `Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`,
            "hivra-beam pack --cwd . --out ./move.b64 --json",
          ),
        );
      }
      const cwd = flags.cwd !== undefined ? path.resolve(String(flags.cwd)) : process.cwd();
      const rawRuntime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "auto";
      if (!VALID_RUNTIMES.has(rawRuntime)) {
        throw new Error(
          formatActionableError(
            `Invalid --runtime "${rawRuntime}". Expected one of: auto, claude-code, codex.`,
            "hivra-beam pack --cwd . --runtime claude-code --json",
          ),
        );
      }
      const moveId = flags["move-id"] !== undefined ? String(flags["move-id"]).trim() : undefined;
      if (moveId !== undefined && !/^[A-Za-z0-9_-]{4,128}$/.test(moveId)) {
        throw new Error(
          formatActionableError(
            `Invalid --move-id "${moveId}": expected 4-128 alphanumeric, dash, or underscore characters.`,
            "hivra-beam pack --cwd . --move-id move-2026 --json",
          ),
        );
      }

      const built = buildMoveBundle({
        cwd,
        runtime: rawRuntime,
        homeDir,
        ...(moveId ? { moveId } : {}),
        summary: flags.summary !== undefined ? String(flags.summary) : "",
      });

      const dryRun = Boolean(flags["dry-run"]);
      let outPath = null;
      if (flags.out !== undefined) {
        outPath = path.resolve(String(flags.out));
        let existingStat = null;
        try {
          existingStat = lstatSync(outPath);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err;
        }
        if (existingStat) {
          if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
            throw new Error(`Refusing to write move bundle to non-regular or symlinked path: ${outPath}`);
          }
        }
        if (!dryRun) {
          mkdirSync(path.dirname(outPath), { recursive: true });
          const tmp = `${outPath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
          try {
            writeFileSync(tmp, `${built.bundleBase64}\n`, { encoding: "utf8", mode: 0o600, flag: "wx" });
            try {
              chmodSync(tmp, 0o600);
            } catch {
              // Ignore on platforms without POSIX chmod.
            }
            renameSync(tmp, outPath);
          } catch (err) {
            try {
              rmSync(tmp, { force: true });
            } catch {
              // Ignore cleanup error.
            }
            throw err;
          }
        }
      }

      const data = {
        dryRun,
        moveId: built.moveId,
        runtime: built.runtime,
        workspaceStrategy: built.workspaceStrategy,
        sessionStrategy: built.sessionStrategy,
        bundleBytes: Buffer.byteLength(built.bundleBase64, "utf8"),
        outputPath: outPath,
        written: Boolean(outPath && !dryRun),
        manifest: built.manifest,
      };
      const lines = [
        `${dryRun ? "DRY RUN - Would pack" : "Packed"} move bundle: ${built.moveId}`,
        `  Runtime:         ${built.runtime} (${built.sessionStrategy})`,
        `  Bundle size:     ${data.bundleBytes} bytes (base64 gzip)`,
        `  SHA-256:         ${built.manifest.content_sha256}`,
        `  Files included:  ${built.manifest.included_baseline_count} baseline, ${built.manifest.included_untracked_count} untracked`,
        `  Secrets guarded: ${built.manifest.excluded_secret_paths.length} excluded, ${built.manifest.redacted_secret_matches} redacted`,
        ...(outPath ? [`  ${dryRun ? "Target path" : "Saved to"}:        ${outPath}`] : []),
      ];
      writeOut(stdout, json, { ok: true, command: "pack", data }, lines);
      return 0;
    }

    if (cmd === "unpack") {
      const readFromStdin = Boolean(flags.stdin) || positionals[1] === "-";
      if (
        (flags.stdin && positionals.length > 1 && !(positionals.length === 2 && positionals[1] === "-")) ||
        (positionals[1] === "-" && positionals.length > 2)
      ) {
        throw new Error(
          formatActionableError(
            "Pass either a bundle file path or --stdin, not both.",
            "cat ./move.b64 | hivra-beam unpack --stdin --json",
          ),
        );
      }
      if (!readFromStdin && positionals.length !== 2) {
        throw new Error(
          formatActionableError(
            "Missing bundle file path. Usage: hivra-beam unpack <bundle-file|--stdin> [--json]",
            "hivra-beam unpack ./move.b64 --json",
          ),
        );
      }
      let bundlePath = null;
      let rawBase64 = "";
      const MAX_BUNDLE_BYTES = 32 * 1024 * 1024;
      if (readFromStdin) {
        if (!stdin || stdin.isTTY) {
          throw new Error(
            formatActionableError(
              "No piped bundle on stdin for --stdin.",
              "cat ./move.b64 | hivra-beam unpack --stdin --json",
            ),
          );
        }
        rawBase64 = (await readBoundedStdin(stdin, { maxBytes: MAX_BUNDLE_BYTES })).trim();
        if (!rawBase64) {
          throw new Error(
            formatActionableError(
              "Standard input was empty for hivra-beam unpack --stdin.",
              "cat ./move.b64 | hivra-beam unpack --stdin --json",
            ),
          );
        }
      } else {
        bundlePath = path.resolve(positionals[1]);
        try {
          rawBase64 = readBoundedRegularFile(bundlePath, {
            label: "Move bundle",
            maxBytes: MAX_BUNDLE_BYTES,
          }).trim();
        } catch (err) {
          const reason =
            err?.code === "ENOENT"
              ? `Move bundle file not found: ${positionals[1]}`
              : err instanceof Error
                ? err.message
                : `Cannot read move bundle "${positionals[1]}": ${String(err)}`;
          throw new Error(formatActionableError(reason, "hivra-beam unpack ./move.b64 --json"));
        }
      }
      const { unpackMoveBundle } = await import("../services/hivra-cli/src/move-engine.mjs");
      const unpacked = unpackMoveBundle(rawBase64);
      const ws = unpacked.workspace || {};
      const data = {
        bundlePath,
        fromStdin: readFromStdin,
        version: unpacked.version ?? null,
        moveId: unpacked.moveId ?? null,
        direction: unpacked.direction ?? null,
        mode: unpacked.mode ?? null,
        runtime: unpacked.runtime ?? null,
        repoName: ws.repoName ?? null,
        gitBranch: ws.gitBranch ?? null,
        gitHeadSha: ws.gitHeadSha ?? null,
        baselineFilesCount: Array.isArray(ws.headFiles) ? ws.headFiles.length : 0,
        untrackedFilesCount: Array.isArray(ws.untrackedFiles) ? ws.untrackedFiles.length : 0,
        diffPatchBytes: typeof ws.diffPatch === "string" ? Buffer.byteLength(ws.diffPatch, "utf8") : 0,
        hasNativeSession: Boolean(unpacked.session),
      };
      const lines = [
        `Move bundle: ${data.moveId || "(unknown)"}`,
        `  Repo:     ${data.repoName || "workspace"} (${data.gitBranch || "no-branch"})`,
        `  Runtime:  ${data.runtime || "unknown"}`,
        `  Files:    ${data.baselineFilesCount} baseline, ${data.untrackedFilesCount} untracked, ${data.diffPatchBytes} diff bytes`,
        `  Session:  ${data.hasNativeSession ? "native resume payload included" : "shared-memory handoff"}`,
      ];
      writeOut(stdout, json, { ok: true, command: "unpack", data }, lines);
      return 0;
    }

    if (cmd === "bundle") {
      const sub = positionals[1];
      if (positionals.length !== 2 || (sub !== "export" && sub !== "import")) {
        throw new Error(
          formatActionableError(
            'Usage: hivra-beam bundle <export|import> ... Run "hivra-beam bundle --help" for flags.',
            "hivra-beam bundle export --workspace . --out ./workspace.zip --json",
          ),
        );
      }
      if (sub === "export") {
        const { exportAgentBundle } = await import("../services/hivra-cli/src/portable-bundle.mjs");
        if (!flags.workspace) {
          throw new Error(
            formatActionableError(
              "Missing required flag --workspace <dir>.",
              "hivra-beam bundle export --workspace . --out ./workspace.zip --json",
            ),
          );
        }
        const secretKeys =
          flags["secret-key"] !== undefined
            ? String(flags["secret-key"])
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const result = exportAgentBundle({
          name: flags.name !== undefined ? String(flags.name) : path.basename(path.resolve(String(flags.workspace))),
          workspaceDir: path.resolve(String(flags.workspace)),
          outputPath: flags.out !== undefined ? path.resolve(String(flags.out)) : undefined,
          secretKeys,
        });
        const lines = [
          `Exported portable bundle: ${result.path}`,
          `  Files:       ${result.fileCount} (SHA-256 manifest verified, sensitive files excluded)`,
          `  Archive:     ${result.bytes} bytes (mode 0600)`,
          ...(result.manifest.requiredSecretKeys.length > 0
            ? [`  Secret keys: ${result.manifest.requiredSecretKeys.join(", ")} (names only, values never packed)`]
            : []),
        ];
        writeOut(stdout, json, { ok: true, command: "bundle export", data: result }, lines);
        return 0;
      }
      if (!flags.bundle || !flags.target) {
        throw new Error(
          formatActionableError(
            "Missing required flags --bundle <file.zip> and --target <dir>.",
            "hivra-beam bundle import --bundle ./workspace.zip --target ./restored --json",
          ),
        );
      }
      const resolvedBundle = path.resolve(String(flags.bundle));
      const resolvedTarget = path.resolve(String(flags.target));
      if (flags["dry-run"]) {
        let archiveBytes;
        try {
          archiveBytes = readBoundedRegularFile(resolvedBundle, {
            label: "Bundle archive",
            maxBytes: 40 * 1024 * 1024,
            encoding: null,
          });
        } catch (err) {
          const reason =
            err?.code === "ENOENT"
              ? `Bundle archive not found: ${flags.bundle}`
              : err instanceof Error
                ? err.message
                : `Cannot read bundle archive "${flags.bundle}": ${String(err)}`;
          throw new Error(
            formatActionableError(
              reason,
              "hivra-beam bundle import --bundle ./workspace.zip --target ./restored --dry-run --json",
            ),
          );
        }
        const dryData = {
          dryRun: true,
          imported: false,
          bundlePath: resolvedBundle,
          bundleBytes: archiveBytes.length,
          targetDir: resolvedTarget,
          targetExists: existsSync(resolvedTarget),
        };
        writeOut(
          stdout,
          json,
          { ok: true, command: "bundle import", data: dryData },
          [
            `DRY RUN: Would import portable bundle ${resolvedBundle} (${archiveBytes.length} bytes) into ${resolvedTarget}`,
          ],
        );
        return 0;
      }
      const confirmed = Boolean(flags.yes || flags.force);
      if (existsSync(resolvedTarget)) {
        const targetStat = lstatSync(resolvedTarget);
        const hasExistingEntries = targetStat.isDirectory() ? readdirSync(resolvedTarget).length > 0 : true;
        if (hasExistingEntries && !confirmed) {
          throw new Error(
            formatActionableError(
              `Target directory "${flags.target}" already exists and is non-empty. Pass --yes (or --force) to confirm overwriting existing files.`,
              `hivra-beam bundle import --bundle ${flags.bundle} --target ${flags.target} --yes --json`,
            ),
          );
        }
      }
      const { importAgentBundle } = await import("../services/hivra-cli/src/portable-bundle.mjs");
      const imported = importAgentBundle({
        bundlePath: resolvedBundle,
        targetDir: resolvedTarget,
      });
      const lines = [
        `Imported portable bundle into ${imported.targetDir}`,
        `  Files verified & written: ${imported.importedFiles.length}`,
        `  Bundle name:              ${imported.manifest.name || "hivra-agent"}`,
      ];
      writeOut(
        stdout,
        json,
        { ok: true, command: "bundle import", data: { ...imported, ...(confirmed ? { confirmed: true } : {}) } },
        lines,
      );
      return 0;
    }

    if (cmd === "sync") {
      const { buildMutagenSyncCreateArgs, detectMutagen } = await import("../services/hivra-cli/src/project-sync.mjs");
      const sub = positionals[1];
      if (positionals.length !== 2 || sub !== "plan") {
        throw new Error(
          formatActionableError(
            "Usage: hivra-beam sync plan --slug <slug> --alpha <dir> --peer <user@host:/path> [--json]",
            "hivra-beam sync plan --slug demo --alpha . --peer dev@box.example:/srv/demo --json",
          ),
        );
      }
      if (!flags.slug || !flags.alpha || !flags.peer) {
        throw new Error(
          formatActionableError(
            "Missing required flags: --slug <slug>, --alpha <dir>, and --peer <user@host:/path>.",
            "hivra-beam sync plan --slug demo --alpha . --peer dev@box.example:/srv/demo --json",
          ),
        );
      }
      let peerIndex = 0;
      if (flags["peer-index"] !== undefined) {
        const rawIdx = String(flags["peer-index"]).trim();
        if (!/^\d+$/.test(rawIdx)) {
          throw new Error(
            formatActionableError(
              `Invalid --peer-index "${rawIdx}": expected integer 0..9999.`,
              "hivra-beam sync plan --slug demo --alpha . --peer dev@box.example:/srv/demo --peer-index 0 --json",
            ),
          );
        }
        peerIndex = Number.parseInt(rawIdx, 10);
      }
      const built = buildMutagenSyncCreateArgs({
        slug: String(flags.slug),
        peerIndex,
        alphaPath: String(flags.alpha),
        peerTarget: String(flags.peer),
        syncMode: flags.mode !== undefined ? String(flags.mode) : "two-way-safe",
        workspaceRoot: flags["workspace-root"] !== undefined ? String(flags["workspace-root"]) : "",
      });
      const mutagen = detectMutagen();
      const data = {
        ...built,
        mutagenInstalled: mutagen.installed,
        mutagenVersion: mutagen.version,
        command: ["mutagen", ...built.args],
      };
      const lines = [
        `Planned Mutagen sync session: ${built.sessionName}`,
        `  Alpha:   ${built.resolvedAlpha}`,
        `  Peer:    ${built.peerTarget}`,
        `  Command: mutagen ${built.args.join(" ")}`,
        `  Mutagen: ${mutagen.installed ? `installed (${mutagen.version})` : `not installed (${mutagen.installHint})`}`,
      ];
      writeOut(stdout, json, { ok: true, command: "sync plan", data }, lines);
      return 0;
    }

    if (cmd === "policy") {
      const {
        PERMISSION_TIERS,
        readAgentPolicy,
        writeAgentPolicy,
      } = await import("../services/hivra-cli/src/session-bridge.mjs");
      const sub = positionals[1] || "show";
      if (sub === "show") {
        if (positionals.length > 2) {
          throw new Error(
            formatActionableError(
              `Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`,
              "hivra-beam policy show --json",
            ),
          );
        }
        const policy = readAgentPolicy({ homeDir, env });
        const lines = [
          `Agent permission tier: ${policy.tier}`,
          `  Policy file: ${policy.path} (${policy.exists ? "exists" : "default"})`,
          `  Valid tiers: ${PERMISSION_TIERS.join(", ")}`,
        ];
        writeOut(stdout, json, { ok: true, command: "policy show", data: policy }, lines);
        return 0;
      }
      if (sub === "set") {
        if (positionals.length !== 3) {
          throw new Error(
            formatActionableError(
              `Missing tier argument. Usage: hivra-beam policy set <${PERMISSION_TIERS.join("|")}> [--home <dir>] [--json]`,
              "hivra-beam policy set observe --json",
            ),
          );
        }
        const updated = writeAgentPolicy(positionals[2], { homeDir, env });
        const lines = [
          `Updated agent permission tier: ${updated.tier}`,
          `  Saved to: ${updated.path} (mode 0600)`,
        ];
        writeOut(stdout, json, { ok: true, command: "policy set", data: updated }, lines);
        return 0;
      }
      throw new Error(
        formatActionableError(
          `Unknown policy subcommand "${sub}". Use "show" or "set <tier>".`,
          "hivra-beam policy set observe --json",
        ),
      );
    }

    writeErr(stdout, stderr, json, cmd, `Unknown command "${cmd}". Run "hivra-beam --help" for usage.`);
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    writeErr(stdout, stderr, json, cmd, message);
    return 2;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(path.resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isExecutedDirectly()) {
  attachEpipeHandlers(process.stdout, process.stderr);
  runBeamCli(process.argv.slice(2))
    .then((code) => {
      if (typeof code === "number" && code !== 0) {
        process.exitCode = code;
      }
    })
    .catch((err) => {
      try {
        process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      } catch {
        // Ignore broken pipe on stderr.
      }
      process.exitCode = 2;
    });
}
