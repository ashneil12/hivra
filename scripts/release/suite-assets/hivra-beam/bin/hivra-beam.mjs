#!/usr/bin/env node
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  buildMoveBundle,
  isSecretPath,
  unpackMoveBundle,
} from "../services/hivra-cli/src/move-engine.mjs";
import {
  exportAgentBundle,
  importAgentBundle,
} from "../services/hivra-cli/src/portable-bundle.mjs";
import {
  buildMutagenSyncCreateArgs,
  detectMutagen,
} from "../services/hivra-cli/src/project-sync.mjs";
import {
  PERMISSION_TIERS,
  checkSessionDaemonHealth,
  findCompanionBinary,
  normalizePermissionTier,
  readAgentPolicy,
  resolveSessionSocketPath,
  writeAgentPolicy,
} from "../services/hivra-cli/src/session-bridge.mjs";

const MAX_BUNDLE_TEXT_BYTES = 16 * 1024 * 1024;
const ALLOWED_RUNTIMES = new Set(["auto", "claude-code", "claude", "codex", "opencode", "custom"]);

export const BEAM_HELP_TEXT = [
  "hivra-beam - Secret-safe session move engine, portable bundles, project sync, and session policy CLI",
  "",
  "Usage:",
  "  hivra-beam check-secret <rel-path> [--json]                                              (alias: secret-check)",
  "  hivra-beam pack [--cwd <dir>] [--runtime <auto|claude-code|codex|opencode>] [--move-id <id>] [--out <file>] [--json]",
  "  hivra-beam inspect-bundle <file> [--json]",
  "  hivra-beam export --workspace <dir> --out <bundle.zip> [--name <label>] [--secret-keys <K1,K2>] [--json]",
  "  hivra-beam import --bundle <bundle.zip> --target <dir> [--json]",
  "  hivra-beam sync-plan --slug <slug> --alpha <dir> --peer <user@host:/path> [--mode <sync-mode>] [--json]",
  "  hivra-beam policy [get|set <observe|workspace-coop|fleet-operator>] [--json]",
  "  hivra-beam --version",
  "  hivra-beam --help",
  "",
  "Commands:",
  "  check-secret    Check whether a relative workspace path is excluded as a secret file",
  "  pack            Build a secret-scrubbed move bundle for a local workspace",
  "  inspect-bundle  Inspect a saved base64 move bundle produced by hivra-beam pack",
  "  export          Export a checksummed portable agent workspace ZIP bundle",
  "  import          Verify SHA-256 checksums and import a portable ZIP bundle safely",
  "  sync-plan       Validate slug/peer and preview the exact Mutagen project-sync command",
  "  policy          Read or update the agent session permission tier and check hivra-sessiond health",
  "",
  "Go PTY session daemon (services/hivra-sessiond/):",
  "  cd services/hivra-sessiond && go test ./...",
  "",
].join("\n");

const VALUE_FLAGS = new Set([
  "cwd",
  "runtime",
  "move-id",
  "out",
  "workspace",
  "name",
  "secret-keys",
  "bundle",
  "target",
  "slug",
  "alpha",
  "peer",
  "mode",
  "peer-index",
]);

const BOOLEAN_FLAGS = new Set(["json", "help", "version"]);

function readBeamVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    if (typeof pkg?.version === "string" && pkg.version.trim()) return pkg.version.trim();
  } catch {}
  return "0.1.0";
}

export function parseBeamArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "-h" || token === "--help") {
      flags.help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      flags.version = true;
      continue;
    }
    if (!token.startsWith("--")) {
      if (token.startsWith("-")) {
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
      if (value === undefined || value.trim() === "" || (eqIdx < 0 && value.startsWith("-"))) {
        throw new Error(`Missing or empty value for "--${key}".`);
      }
      if (eqIdx < 0) i += 1;
      flags[key] = value;
      continue;
    }
    throw new Error(`Unknown flag "--${key}". Run "hivra-beam --help" for usage.`);
  }
  return { positionals, flags };
}

function validateSafePathArg(raw, label) {
  const s = String(raw || "");
  if (!s.trim() || s.includes("\0")) {
    throw new Error(`Invalid --${label} path.`);
  }
  return path.resolve(s);
}

function assertNotSymlinkIfExists(filePath, label) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink for ${label}: ${filePath}`);
    }
    if (st.isDirectory()) {
      throw new Error(`Refusing directory path for file ${label}: ${filePath}`);
    }
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

function readRegularFileBounded(filePath) {
  if (typeof filePath !== "string" || !filePath.trim() || filePath.includes("\0")) {
    throw new Error("Invalid file path.");
  }
  const abs = path.resolve(filePath);
  let st;
  try {
    st = lstatSync(abs);
  } catch (err) {
    throw new Error(`Cannot read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Refusing non-regular file or symlink: ${filePath}`);
  }
  if (st.size > MAX_BUNDLE_TEXT_BYTES) {
    throw new Error(`File exceeds maximum allowed size (${MAX_BUNDLE_TEXT_BYTES} bytes).`);
  }
  return readFileSync(abs, "utf8");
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
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {},
) {
  const wantsJson = Array.isArray(argv) && argv.includes("--json");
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
  const aliasMap = {
    "secret-check": "check-secret",
  };
  const cmd = aliasMap[rawCmd] || rawCmd;
  const json = Boolean(flags.json);

  if (flags.version || cmd === "version") {
    const version = readBeamVersion();
    writeOut(stdout, json, { ok: true, command: "version", data: { name: "hivra-beam", version } }, [
      `hivra-beam v${version}`,
    ]);
    return 0;
  }

  if (flags.help || cmd === "help") {
    stdout.write(BEAM_HELP_TEXT);
    return 0;
  }

  try {
    if (cmd === "check-secret") {
      if (positionals.length < 2) {
        throw new Error('Missing relative path. Usage: hivra-beam check-secret <rel-path> [--json]');
      }
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const relPath = positionals[1];
      if (relPath.includes("\0")) {
        throw new Error("Path contains null byte.");
      }
      const excluded = isSecretPath(relPath);
      const data = { path: relPath, isSecret: excluded, safeToPack: !excluded };
      writeOut(
        stdout,
        json,
        { ok: true, command: "check-secret", data },
        [
          `Path:   ${relPath}`,
          `Status: ${excluded ? "EXCLUDED (secret path)" : "SAFE (included in move bundles)"}`,
        ],
      );
      return 0;
    }

    if (cmd === "pack") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      const cwd = flags.cwd !== undefined ? validateSafePathArg(flags.cwd, "cwd") : process.cwd();
      const runtime = flags.runtime !== undefined ? String(flags.runtime).trim().toLowerCase() : "auto";
      if (!ALLOWED_RUNTIMES.has(runtime)) {
        throw new Error(`Invalid --runtime "${runtime}". Expected one of: auto, claude-code, codex, opencode, custom.`);
      }
      const bundle = buildMoveBundle({
        cwd,
        runtime,
        ...(flags["move-id"] !== undefined ? { moveId: String(flags["move-id"]).trim() } : {}),
      });
      let outPath = null;
      if (flags.out !== undefined) {
        outPath = validateSafePathArg(flags.out, "out");
        assertNotSymlinkIfExists(outPath, "--out");
        mkdirSync(path.dirname(outPath), { recursive: true });
        writeFileSync(outPath, `${bundle.bundleBase64}\n`, { encoding: "utf8", mode: 0o600 });
      }
      const summary = {
        moveId: bundle.moveId,
        runtime: bundle.runtime,
        sessionStrategy: bundle.sessionStrategy,
        bundleBytes: Buffer.byteLength(bundle.bundleBase64, "utf8"),
        excludedSecretPaths: bundle.excludedSecretPaths || [],
        redactedSecretMatches: bundle.redactedSecretMatches || 0,
        gitBranch: bundle.gitBranch || null,
        gitHeadSha: bundle.gitHeadSha || null,
        ...(outPath ? { outputPath: outPath } : {}),
      };
      writeOut(
        stdout,
        json,
        { ok: true, command: "pack", data: summary },
        [
          `Packed move bundle: ${summary.moveId}`,
          `  Runtime:          ${summary.runtime} (${summary.sessionStrategy})`,
          `  Bundle size:      ${summary.bundleBytes} bytes (base64 gzip)`,
          `  Excluded secrets: ${summary.excludedSecretPaths.length}`,
          `  Redacted matches: ${summary.redactedSecretMatches}`,
          ...(outPath ? [`  Saved to:         ${outPath}`] : []),
        ],
      );
      return 0;
    }

    if (cmd === "inspect-bundle") {
      if (positionals.length < 2) {
        throw new Error('Missing bundle file. Usage: hivra-beam inspect-bundle <file> [--json]');
      }
      if (positionals.length > 2) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
      }
      const raw = readRegularFileBounded(positionals[1]).trim();
      const unpacked = unpackMoveBundle(raw);
      const data = {
        moveId: unpacked.moveId || null,
        runtime: unpacked.runtime || null,
        direction: unpacked.direction || null,
        mode: unpacked.mode || null,
        sessionStrategy: unpacked.sessionStrategy || null,
        gitBranch: unpacked.workspace?.gitBranch || null,
        gitHeadSha: unpacked.workspace?.gitHeadSha || null,
        changedFileCount: Array.isArray(unpacked.workspace?.changedFiles) ? unpacked.workspace.changedFiles.length : 0,
        untrackedFileCount: Array.isArray(unpacked.workspace?.untrackedFiles) ? unpacked.workspace.untrackedFiles.length : 0,
        excludedSecretPaths: unpacked.workspace?.excludedSecretPaths || [],
      };
      writeOut(
        stdout,
        json,
        { ok: true, command: "inspect-bundle", data },
        [
          `Move bundle: ${data.moveId || "unknown"}`,
          `  Runtime:          ${data.runtime || "unknown"} (${data.direction || "unknown"})`,
          `  Git:              ${data.gitBranch || "non-git"}${data.gitHeadSha ? ` @ ${data.gitHeadSha.slice(0, 12)}` : ""}`,
          `  Changed files:    ${data.changedFileCount} changed, ${data.untrackedFileCount} untracked`,
          `  Excluded secrets: ${data.excludedSecretPaths.length}`,
        ],
      );
      return 0;
    }

    if (cmd === "export") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!flags.workspace) {
        throw new Error('Missing --workspace <dir>. Usage: hivra-beam export --workspace <dir> --out <bundle.zip>');
      }
      if (!flags.out) {
        throw new Error('Missing --out <bundle.zip>. Usage: hivra-beam export --workspace <dir> --out <bundle.zip>');
      }
      const workspaceDir = validateSafePathArg(flags.workspace, "workspace");
      const outputPath = validateSafePathArg(flags.out, "out");
      assertNotSymlinkIfExists(outputPath, "--out");
      const secretKeys =
        flags["secret-keys"] !== undefined
          ? String(flags["secret-keys"])
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      const res = exportAgentBundle({
        name: flags.name !== undefined ? String(flags.name).trim() : "hivra-agent",
        workspaceDir,
        outputPath,
        secretKeys,
      });
      writeOut(
        stdout,
        json,
        { ok: true, command: "export", data: res },
        [
          `Exported portable bundle: ${res.path}`,
          `  Name:        ${res.manifest.name}`,
          `  Files:       ${res.fileCount} (${res.bytes} bytes)`,
          `  Secret keys: ${res.manifest.requiredSecretKeys.length > 0 ? res.manifest.requiredSecretKeys.join(", ") : "none"}`,
        ],
      );
      return 0;
    }

    if (cmd === "import") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!flags.bundle) {
        throw new Error('Missing --bundle <bundle.zip>. Usage: hivra-beam import --bundle <bundle.zip> --target <dir>');
      }
      if (!flags.target) {
        throw new Error('Missing --target <dir>. Usage: hivra-beam import --bundle <bundle.zip> --target <dir>');
      }
      const bundlePath = validateSafePathArg(flags.bundle, "bundle");
      const st = lstatSync(bundlePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Refusing non-regular bundle path or symlink: ${flags.bundle}`);
      }
      const targetDir = validateSafePathArg(flags.target, "target");
      const res = importAgentBundle({ bundlePath, targetDir });
      writeOut(
        stdout,
        json,
        { ok: true, command: "import", data: res },
        [
          `Imported portable bundle into: ${res.targetDir}`,
          `  Name:           ${res.manifest.name}`,
          `  Verified files: ${res.importedFiles.length}`,
        ],
      );
      return 0;
    }

    if (cmd === "sync-plan") {
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument(s): ${positionals.slice(1).join(" ")}.`);
      }
      if (!flags.slug || !flags.alpha || !flags.peer) {
        throw new Error(
          'Missing required flags. Usage: hivra-beam sync-plan --slug <slug> --alpha <dir> --peer <user@host:/path>',
        );
      }
      let peerIndex = 0;
      if (flags["peer-index"] !== undefined) {
        const rawIdx = String(flags["peer-index"]).trim();
        if (!/^\d+$/.test(rawIdx)) {
          throw new Error(`Invalid --peer-index "${flags["peer-index"]}": expected non-negative integer.`);
        }
        peerIndex = Number.parseInt(rawIdx, 10);
      }
      const spec = buildMutagenSyncCreateArgs({
        slug: String(flags.slug).trim(),
        peerIndex,
        alphaPath: String(flags.alpha).trim(),
        peerTarget: String(flags.peer).trim(),
        ...(flags.mode !== undefined ? { syncMode: String(flags.mode).trim() } : {}),
      });
      const mutagen = detectMutagen();
      const data = {
        sessionName: spec.sessionName,
        args: spec.args,
        command: ["mutagen", ...spec.args],
        mutagen,
      };
      writeOut(
        stdout,
        json,
        { ok: true, command: "sync-plan", data },
        [
          `Mutagen session: ${spec.sessionName}`,
          `Mutagen binary:  ${mutagen.installed ? mutagen.version || "installed" : "not installed"}`,
          `Command:         mutagen ${spec.args.join(" ")}`,
        ],
      );
      return 0;
    }

    if (cmd === "policy") {
      const sub = positionals[1] || "get";
      if (sub === "get") {
        if (positionals.length > 2) {
          throw new Error(`Unexpected extra argument(s): ${positionals.slice(2).join(" ")}.`);
        }
        const policy = readAgentPolicy({ env });
        const socketPath = resolveSessionSocketPath({ env });
        const daemonHealth = await checkSessionDaemonHealth({ socketPath, env });
        const sessiondBin = findCompanionBinary("hivra-sessiond", { env });
        const data = {
          policy,
          allowedTiers: PERMISSION_TIERS,
          sessionDaemon: { ...daemonHealth, binary: sessiondBin || null },
        };
        writeOut(
          stdout,
          json,
          { ok: true, command: "policy", data },
          [
            `Permission tier: ${policy.tier}${policy.exists ? "" : " (default)"}`,
            `Policy file:     ${policy.path}`,
            `Session daemon:  ${daemonHealth.running ? "running" : "stopped"} (${socketPath})`,
            `Session binary:  ${sessiondBin || "not found in PATH (build from services/hivra-sessiond/)"}`,
          ],
        );
        return 0;
      }
      if (sub === "set") {
        if (positionals.length !== 3) {
          throw new Error(`Usage: hivra-beam policy set <${PERMISSION_TIERS.join("|")}>`);
        }
        const tier = normalizePermissionTier(positionals[2]);
        const saved = writeAgentPolicy(tier, { env });
        writeOut(
          stdout,
          json,
          { ok: true, command: "policy", data: saved },
          [`Updated session permission tier to "${saved.tier}" (${saved.path}).`],
        );
        return 0;
      }
      throw new Error(`Unknown policy subcommand "${sub}". Use "policy get" or "policy set <tier>".`);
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
  const ignoreEpipe = (err) => {
    if (err && err.code === "EPIPE") {
      process.exitCode = 0;
      return;
    }
    throw err;
  };
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);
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
