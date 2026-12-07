import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

import { scrubSecretsFromText } from "../../hivra-agent-link/src/capture-hook.mjs";
import { runMemoryCommand } from "./memory-bridge.mjs";
import { packClaudeSession, restoreClaudeSession } from "./session-adapters/claude-code.mjs";
import { packCodexSession, restoreCodexSession } from "./session-adapters/codex.mjs";
import { buildSharedMemoryHandoffPayload } from "./session-adapters/shared-memory-handoff.mjs";

const MAX_UNTRACKED_FILES = 40;
const MAX_UNTRACKED_FILE_BYTES = 128 * 1024;
const MAX_TOTAL_BUNDLE_BYTES = 6 * 1024 * 1024;

const SECRET_FILE_PATTERNS = [
  /^\.env$/i,
  /^\.env\..+/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /(^|\/)\.ssh(\/|$)/i,
  /(^|\/)\.aws(\/|$)/i,
  /(^|\/)\.git\/credentials$/i,
  /credentials\.json$/i,
  /service-account.*\.json$/i,
];

const SKIP_DIR_PATTERNS = [
  /(^|\/)node_modules(\/|$)/,
  /(^|\/)\.next(\/|$)/,
  /(^|\/)target(\/|$)/,
  /(^|\/)dist(\/|$)/,
  /(^|\/)build(\/|$)/,
  /(^|\/)\.git(\/|$)/,
];

export function isSecretPath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  const base = path.basename(normalized);
  return SECRET_FILE_PATTERNS.some((re) => re.test(normalized) || re.test(base));
}

function isSkippedDirPath(relPath) {
  const normalized = String(relPath || "").replace(/\\/g, "/");
  return SKIP_DIR_PATTERNS.some((re) => re.test(normalized));
}

function gitExec(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    if (allowFail) return "";
    throw err;
  }
}

export function resolveMovesDir(homeDir = os.homedir()) {
  const dir = path.join(homeDir, ".hivra", "moves");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function resolveDelegationFilePath(homeDir = os.homedir()) {
  return path.join(homeDir, ".hivra", "active-delegation.json");
}

export function packageWorkspace({ cwd = process.cwd() } = {}) {
  const absCwd = path.resolve(cwd);
  const isGit = Boolean(gitExec(absCwd, ["rev-parse", "--is-inside-work-tree"], { allowFail: true }).trim());
  const excludedSecretPaths = [];
  let redactedSecretMatches = 0;

  let gitHeadSha = null;
  let gitBranch = null;
  let gitRemoteUrl = null;
  let diffPatch = "";
  const untrackedFiles = [];
  const changedFiles = [];

  if (isGit) {
    const revLines = gitExec(absCwd, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"], { allowFail: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    gitHeadSha = revLines[0] || null;
    gitBranch = revLines[1] || null;
    gitRemoteUrl = gitExec(absCwd, ["remote", "get-url", "origin"], { allowFail: true }).trim() || null;

    const rawDiff = gitExec(absCwd, ["diff", "HEAD"], { allowFail: true });
    diffPatch = scrubSecretsFromText(rawDiff);
    if (diffPatch !== rawDiff) {
      redactedSecretMatches += (diffPatch.match(/\[REDACTED\]/g) || []).length;
    }

    const trackedChanged = [...new Set(
      [...rawDiff.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean),
    )];
    for (const f of trackedChanged) {
      if (isSecretPath(f)) {
        excludedSecretPaths.push(f);
      } else {
        changedFiles.push(f);
      }
    }

    const untrackedRaw = gitExec(absCwd, ["ls-files", "--others", "--exclude-standard"], { allowFail: true })
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const rel of untrackedRaw) {
      if (isSkippedDirPath(rel)) continue;
      if (isSecretPath(rel)) {
        excludedSecretPaths.push(rel);
        continue;
      }
      if (untrackedFiles.length >= MAX_UNTRACKED_FILES) break;
      const full = path.join(absCwd, rel);
      try {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size > MAX_UNTRACKED_FILE_BYTES) continue;
        const rawText = fs.readFileSync(full, "utf8");
        const cleanText = scrubSecretsFromText(rawText);
        if (cleanText !== rawText) {
          redactedSecretMatches += (cleanText.match(/\[REDACTED\]/g) || []).length;
        }
        untrackedFiles.push({ path: rel, content: cleanText });
        changedFiles.push(rel);
      } catch {
        // Ignore unreadable untracked file
      }
    }
  }

  return {
    isGit,
    cwd: absCwd,
    gitHeadSha,
    gitBranch,
    gitRemoteUrl,
    diffPatch,
    untrackedFiles,
    changedFiles,
    excludedSecretPaths,
    redactedSecretMatches,
  };
}

export function detectRuntimeForMove({ runtime = "auto", cwd = process.cwd(), homeDir = os.homedir() } = {}) {
  const normalized = String(runtime || "auto").toLowerCase();
  if (normalized !== "auto") return normalized;
  if (packClaudeSession({ cwd, homeDir })) return "claude-code";
  if (packCodexSession({ cwd, homeDir })) return "codex";
  return "claude-code";
}

export function buildMoveBundle({
  moveId = crypto.randomUUID(),
  direction = "local_to_cloud",
  mode = "transfer",
  runtime = "auto",
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  workspaceStrategy = "git_patch_bundle",
  summary = "",
} = {}) {
  const resolvedRuntime = detectRuntimeForMove({ runtime, cwd, homeDir });
  const workspace = packageWorkspace({ cwd });

  let packedSession = null;
  let sessionStrategy = "shared_memory_handoff";
  if (resolvedRuntime === "claude-code" || resolvedRuntime === "claude") {
    packedSession = packClaudeSession({ cwd, remoteCwd, homeDir, sessionId });
    if (packedSession) sessionStrategy = "native_resume";
  } else if (resolvedRuntime === "codex") {
    packedSession = packCodexSession({ cwd, remoteCwd, homeDir, sessionId });
    if (packedSession) sessionStrategy = "native_resume";
  }

  const totalRedacted =
    workspace.redactedSecretMatches + (packedSession?.redactedSecretMatches || 0);

  const handoff = buildSharedMemoryHandoffPayload({
    moveId,
    runtime: resolvedRuntime,
    direction,
    gitBranch: workspace.gitBranch,
    gitHeadSha: workspace.gitHeadSha,
    changedFiles: workspace.changedFiles,
    summary,
  });

  const payloadObj = {
    version: 1,
    moveId,
    direction,
    mode,
    runtime: resolvedRuntime,
    workspace: {
      gitHeadSha: workspace.gitHeadSha,
      gitBranch: workspace.gitBranch,
      gitRemoteUrl: workspace.gitRemoteUrl,
      diffPatch: workspace.diffPatch,
      untrackedFiles: workspace.untrackedFiles,
    },
    session: packedSession,
    handoff,
  };

  const jsonPayload = JSON.stringify(payloadObj);
  const compressed = zlib.gzipSync(Buffer.from(jsonPayload, "utf8"), { level: 6 }).toString("base64");
  if (Buffer.byteLength(compressed, "utf8") > MAX_TOTAL_BUNDLE_BYTES) {
    throw new Error("Packaged move bundle exceeds 6 MiB limit; commit large files or use --sync mutagen.");
  }
  const contentSha256 = crypto.createHash("sha256").update(compressed, "utf8").digest("hex");

  const manifest = {
    move_id: moveId,
    runtime: resolvedRuntime,
    workspace_strategy: workspaceStrategy,
    session_strategy: sessionStrategy,
    git_head_sha: workspace.gitHeadSha || undefined,
    git_branch: workspace.gitBranch || undefined,
    git_remote_url: workspace.gitRemoteUrl || undefined,
    included_untracked_count: workspace.untrackedFiles.length,
    excluded_secret_paths: workspace.excludedSecretPaths,
    redacted_secret_matches: totalRedacted,
    content_sha256: contentSha256,
    expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
  };

  return {
    moveId,
    runtime: resolvedRuntime,
    workspaceStrategy,
    sessionStrategy,
    manifest,
    bundleBase64: compressed,
    handoff,
    resumeCommand: packedSession?.resumeCommand || null,
  };
}

export function unpackMoveBundle(bundleBase64) {
  const buf = zlib.gunzipSync(Buffer.from(String(bundleBase64 || ""), "base64"));
  return JSON.parse(buf.toString("utf8"));
}

export function saveLocalMoveRecord(record, { homeDir = os.homedir() } = {}) {
  const dir = resolveMovesDir(homeDir);
  const filePath = path.join(dir, `${record.move_id}.json`);
  fs.writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  return filePath;
}

export function listLocalMoveRecords({ homeDir = os.homedir() } = {}) {
  const dir = resolveMovesDir(homeDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => {
      try {
        return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.updated_at || b.created_at || "").localeCompare(String(a.updated_at || a.created_at || "")));
}

function _remoteRestoreRunner(rawBase64, rawRemoteCwd) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const zlib = require("zlib");
  const cp = require("child_process");

  const remoteCwd = path.resolve(rawRemoteCwd);
  const data = JSON.parse(zlib.gunzipSync(Buffer.from(rawBase64, "base64")).toString("utf8"));
  fs.mkdirSync(remoteCwd, { recursive: true });

  if (data.workspace && Array.isArray(data.workspace.untrackedFiles)) {
    for (const f of data.workspace.untrackedFiles) {
      if (!f || !f.path) continue;
      if (/^\.env(\.|$)|\.pem$|\.key$|^id_(rsa|ed25519)/i.test(path.basename(f.path))) continue;
      const dest = path.resolve(remoteCwd, f.path);
      if (!dest.startsWith(remoteCwd + path.sep)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(f.content || ""), "utf8");
    }
  }
  if (data.workspace && data.workspace.diffPatch && data.workspace.diffPatch.trim()) {
    const p = path.join(os.tmpdir(), "hivra-cloud-apply-" + Date.now() + ".patch");
    fs.writeFileSync(p, data.workspace.diffPatch, "utf8");
    try {
      cp.execFileSync("git", ["apply", "--whitespace=nowarn", p], { cwd: remoteCwd, stdio: "ignore" });
    } catch {
      // ignore patch conflict if repo state differs
    }
    try {
      fs.unlinkSync(p);
    } catch {
      // ignore
    }
  }
  if (data.session && data.session.runtime === "claude-code" && data.session.sessionId) {
    const enc = remoteCwd.replace(/[^A-Za-z0-9]/g, "-").replace(/-+/g, "-");
    const d = path.join(os.homedir(), ".claude", "projects", enc);
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const remapped = String(data.session.jsonl || "").split("/workspace").join(remoteCwd);
    fs.writeFileSync(path.join(d, path.basename(data.session.sessionId) + ".jsonl"), remapped, { mode: 0o600 });
  } else if (data.session && data.session.runtime === "codex" && data.session.sessionId) {
    const d = path.join(os.homedir(), ".codex", "sessions");
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    const remapped = String(data.session.content || "").split("/workspace").join(remoteCwd);
    fs.writeFileSync(
      path.join(d, path.basename(data.session.relPath || data.session.sessionId + ".jsonl")),
      remapped,
      { mode: 0o600 },
    );
  }
  console.log(JSON.stringify({ restored: true, moveId: data.moveId, remoteCwd }));
}

export function buildRemoteRestoreNodeScript(bundleBase64, remoteCwd = "/workspace") {
  return `(${_remoteRestoreRunner.toString()})(${JSON.stringify(String(bundleBase64 || ""))}, ${JSON.stringify(String(remoteCwd || "/workspace"))});`;
}

function _remotePackRunner(rawCwd, rawRuntime) {
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  const zlib = require("zlib");
  const cp = require("child_process");
  const crypto = require("crypto");

  const cwd = path.resolve(rawCwd);
  const runtime = rawRuntime;
  const scrub = (s) =>
    String(s || "")
      .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED]")
      .replace(/\bsk-(?:or-v1-|ant-api\d*-|proj-)?[A-Za-z0-9_-]{16,}\b/g, "[REDACTED]")
      .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "[REDACTED]")
      .replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
  const g = (a) => {
    try {
      return cp.execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return "";
    }
  };
  const diffPatch = scrub(g(["diff", "HEAD"]));
  const gitHeadSha = g(["rev-parse", "HEAD"]).trim() || null;
  const gitBranch = g(["rev-parse", "--abbrev-ref", "HEAD"]).trim() || null;
  const untrackedFiles = [];
  for (const rel of g(["ls-files", "--others", "--exclude-standard"]).split(/\r?\n/).filter(Boolean).slice(0, 30)) {
    const norm = rel.replace(/\\/g, "/");
    if (/(^|\/)(node_modules|\.next|target|dist)(\/|$)/.test(norm)) continue;
    if (/^\.env(\.|$)|\.pem$|\.key$|^id_(rsa|ed25519)/i.test(path.basename(norm))) continue;
    try {
      const full = path.join(cwd, rel);
      if (fs.statSync(full).size <= 131072) {
        untrackedFiles.push({ path: rel, content: scrub(fs.readFileSync(full, "utf8")) });
      }
    } catch {
      // ignore
    }
  }
  let session = null;
  try {
    if (runtime === "codex") {
      const root = path.join(os.homedir(), ".codex", "sessions");
      if (fs.existsSync(root)) {
        const files = fs
          .readdirSync(root)
          .filter((f) => f.endsWith(".jsonl") || f.endsWith(".json"))
          .map((f) => ({ f, full: path.join(root, f), m: fs.statSync(path.join(root, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m);
        if (files[0]) {
          const raw = scrub(fs.readFileSync(files[0].full, "utf8")).split(cwd).join("/workspace").slice(-1048576);
          session = {
            runtime: "codex",
            sessionId: files[0].f.replace(/\.jsonl$|\.json$/, ""),
            relPath: files[0].f,
            content: raw,
          };
        }
      }
    } else {
      const enc = cwd.replace(/[^A-Za-z0-9]/g, "-").replace(/-+/g, "-");
      const dir = path.join(os.homedir(), ".claude", "projects", enc);
      if (fs.existsSync(dir)) {
        const files = fs
          .readdirSync(dir)
          .filter((f) => f.endsWith(".jsonl"))
          .map((f) => ({ f, full: path.join(dir, f), m: fs.statSync(path.join(dir, f)).mtimeMs }))
          .sort((a, b) => b.m - a.m);
        if (files[0]) {
          const raw = scrub(fs.readFileSync(files[0].full, "utf8")).split(cwd).join("/workspace").slice(-1048576);
          session = {
            runtime: "claude-code",
            sessionId: files[0].f.replace(/\.jsonl$/, ""),
            jsonl: raw,
          };
        }
      }
    }
  } catch {
    // ignore
  }
  const payload = {
    version: 1,
    moveId: crypto.randomUUID(),
    direction: "cloud_to_local",
    mode: "transfer",
    runtime,
    workspace: { gitHeadSha, gitBranch, diffPatch, untrackedFiles },
    session,
  };
  const b64 = zlib.gzipSync(Buffer.from(JSON.stringify(payload), "utf8")).toString("base64");
  console.log(JSON.stringify({ ok: true, bundleBase64: b64 }));
}

export function buildRemotePackNodeScript(remoteCwd = "/workspace", runtime = "claude-code") {
  return `(${_remotePackRunner.toString()})(${JSON.stringify(String(remoteCwd || "/workspace"))}, ${JSON.stringify(String(runtime || "claude-code"))});`;
}

async function resolveOrLaunchMoveComputer(hubClient, { computerId = "auto", runtime = "claude-code", autoLaunch = false } = {}) {
  if (!hubClient) return computerId;
  if (computerId && computerId !== "auto") return computerId;
  try {
    const list = typeof hubClient.listComputers === "function" ? await hubClient.listComputers() : [];
    const running = (Array.isArray(list) ? list : []).filter((c) => c && c.status === "running");
    const preferred =
      running.find((c) => String(c.type || "").toLowerCase().includes(runtime === "codex" ? "codex" : "claude")) ||
      running[0];
    if (preferred?.id) return String(preferred.id);
    if (autoLaunch && typeof hubClient.launchCloudComputer === "function") {
      const launched = await hubClient.launchCloudComputer({
        name: `hivra-move-${Date.now().toString(36)}`,
        type: runtime === "codex" ? "codex" : "claude",
      });
      const id = launched?.computer?.id || launched?.id;
      if (id) return String(id);
    }
  } catch {
    // Fall back to "auto" when cloud listing/launch is unavailable.
  }
  return computerId;
}

export async function moveToCloud({
  hubClient = null,
  computerId = "auto",
  mode = "transfer",
  runtime = "auto",
  sync = "git",
  cwd = process.cwd(),
  remoteCwd = "/workspace",
  homeDir = os.homedir(),
  sessionId,
  summary = "",
  dryRun = false,
  autoLaunch = false,
  brainStateDir,
} = {}) {
  const workspaceStrategy = sync === "mutagen" ? "mutagen_sync" : "git_patch_bundle";
  const built = buildMoveBundle({
    direction: "local_to_cloud",
    mode,
    runtime,
    cwd,
    remoteCwd,
    homeDir,
    sessionId,
    workspaceStrategy,
    summary,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      mode,
      direction: "local_to_cloud",
      target_computer_id: computerId,
      manifest: built.manifest,
      resume_command: built.resumeCommand,
    };
  }

  // Mode B: Stay-in-App Cloud Delegation
  if (mode === "delegate") {
    const delegationPath = resolveDelegationFilePath(homeDir);
    fs.mkdirSync(path.dirname(delegationPath), { recursive: true, mode: 0o700 });
    const delegationRecord = {
      move_id: built.moveId,
      mode: "delegate",
      target_computer_id: computerId,
      local_workspace_path: path.resolve(cwd),
      remote_workspace_path: remoteCwd,
      workspace_strategy: workspaceStrategy,
      runtime: built.runtime,
      activated_at: new Date().toISOString(),
    };
    fs.writeFileSync(delegationPath, `${JSON.stringify(delegationRecord, null, 2)}\n`, { mode: 0o600 });

    if (hubClient) {
      await hubClient
        .createSessionMove({
          move_id: built.moveId,
          direction: "local_to_cloud",
          mode: "delegate",
          runtime: built.runtime,
          target_computer_id: computerId,
          workspace_strategy: workspaceStrategy,
          session_strategy: built.sessionStrategy,
          manifest: built.manifest,
        })
        .catch(() => {});
    }

    const op = {
      move_id: built.moveId,
      direction: "local_to_cloud",
      mode: "delegate",
      runtime: built.runtime,
      target_computer_id: computerId,
      local_workspace_path: path.resolve(cwd),
      remote_workspace_path: remoteCwd,
      manifest: built.manifest,
      state: "active",
      delegation_path: delegationPath,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
    saveLocalMoveRecord(op, { homeDir });
    return { ok: true, operation: op };
  }

  // Mode A: Full Session Transfer
  const resolvedComputerId = await resolveOrLaunchMoveComputer(hubClient, {
    computerId,
    runtime: built.runtime,
    autoLaunch,
  });

  let remoteMove = null;
  let remoteRestored = false;
  if (hubClient) {
    remoteMove = await hubClient.createSessionMove({
      move_id: built.moveId,
      direction: "local_to_cloud",
      mode: "transfer",
      runtime: built.runtime,
      target_computer_id: resolvedComputerId,
      workspace_strategy: workspaceStrategy,
      session_strategy: built.sessionStrategy,
      manifest: built.manifest,
      bundle: built.bundleBase64,
    });

    if (
      resolvedComputerId &&
      resolvedComputerId !== "auto" &&
      typeof hubClient.execOnCloudComputer === "function"
    ) {
      try {
        const script = buildRemoteRestoreNodeScript(built.bundleBase64, remoteCwd);
        await hubClient.execOnCloudComputer(resolvedComputerId, {
          argv: ["node", "-e", script],
          timeoutMs: 60_000,
        });
        remoteRestored = true;
        if (typeof hubClient.updateSessionMove === "function") {
          await hubClient
            .updateSessionMove(built.moveId, {
              state: "active",
              resume_command: `hivra attach ${resolvedComputerId}`,
              purge_bundle: true,
            })
            .catch(() => {});
        }
      } catch {
        remoteRestored = false;
      }
    }
  }

  // Always publish Shared Memory handoff fallback (best-effort)
  const effectiveBrainDir =
    brainStateDir || (homeDir ? path.join(homeDir, ".config", "hivra", "brain-link") : undefined);
  await runMemoryCommand(
    "handoff",
    [built.handoff.title],
    {
      slug: built.handoff.slug,
      body: built.handoff.body_md,
      status: "open",
      from: built.runtime,
    },
    { brainStateDir: effectiveBrainDir, homeDir },
  ).catch(() => {});

  const resumeCmd =
    resolvedComputerId && resolvedComputerId !== "auto"
      ? `hivra attach ${resolvedComputerId}`
      : built.resumeCommand || "hivra attach";

  const op = {
    move_id: built.moveId,
    direction: "local_to_cloud",
    mode: "transfer",
    runtime: built.runtime,
    target_computer_id: resolvedComputerId,
    local_workspace_path: path.resolve(cwd),
    remote_workspace_path: remoteCwd,
    manifest: built.manifest,
    state: remoteRestored || !remoteMove ? "active" : "transferring_session",
    remote_restored: remoteRestored,
    resume_command: resumeCmd,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  saveLocalMoveRecord(op, { homeDir });
  return { ok: true, operation: op, remoteMove };
}

/**
 * Safely applies a cloud move bundle back onto the local machine (SM-M8).
 * Never overwrites a dirty working tree: records rollback_ref and creates a
 * dedicated branch `hivra/cloud-<short-id>` by default.
 */
export function applyCloudBundleLocally({
  bundleBase64,
  cwd = process.cwd(),
  homeDir = os.homedir(),
  applyMode = "branch",
} = {}) {
  const absCwd = path.resolve(cwd);
  const unpacked = unpackMoveBundle(bundleBase64);
  const shortId = String(unpacked.moveId || crypto.randomUUID()).slice(0, 8);
  const originalBranch = gitExec(absCwd, ["rev-parse", "--abbrev-ref", "HEAD"], { allowFail: true }).trim();
  const originalHead = gitExec(absCwd, ["rev-parse", "HEAD"], { allowFail: true }).trim();
  const dirtyStatus = gitExec(absCwd, ["status", "--porcelain"], { allowFail: true }).trim();

  if (dirtyStatus && applyMode !== "branch") {
    throw new Error(
      "Local working tree has uncommitted changes. Refusing to overwrite; re-run with --apply branch (default) to pull safely onto a new branch.",
    );
  }

  let rollbackRef = originalBranch && originalBranch !== "HEAD" ? originalBranch : originalHead;
  let targetBranch = originalBranch;
  let stashCreated = false;

  if (dirtyStatus) {
    gitExec(absCwd, ["stash", "push", "-u", "-m", `hivra-move-rollback-${shortId}`]);
    stashCreated = true;
  }

  if (applyMode === "branch") {
    targetBranch = `hivra/cloud-${shortId}`;
    gitExec(absCwd, ["checkout", "-B", targetBranch]);
  }

  if (unpacked.workspace?.diffPatch && unpacked.workspace.diffPatch.trim()) {
    const tmpPatch = path.join(os.tmpdir(), `hivra-move-${shortId}.patch`);
    fs.writeFileSync(tmpPatch, unpacked.workspace.diffPatch, "utf8");
    try {
      gitExec(absCwd, ["apply", "--whitespace=nowarn", tmpPatch]);
    } finally {
      try {
        fs.unlinkSync(tmpPatch);
      } catch {
        // Ignore cleanup error
      }
    }
  }

  if (Array.isArray(unpacked.workspace?.untrackedFiles)) {
    for (const file of unpacked.workspace.untrackedFiles) {
      if (!file?.path || isSecretPath(file.path)) continue;
      const dest = path.resolve(absCwd, file.path);
      if (!dest.startsWith(absCwd + path.sep)) continue; // Path traversal guard
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, String(file.content ?? ""), "utf8");
    }
  }

  let restoredSession = null;
  if (unpacked.session?.runtime === "claude-code") {
    restoredSession = restoreClaudeSession({ packed: unpacked.session, targetCwd: absCwd, homeDir });
  } else if (unpacked.session?.runtime === "codex") {
    restoredSession = restoreCodexSession({ packed: unpacked.session, targetCwd: absCwd, homeDir });
  }

  const record = {
    move_id: unpacked.moveId || crypto.randomUUID(),
    direction: "cloud_to_local",
    mode: "transfer",
    runtime: unpacked.runtime || "claude-code",
    local_workspace_path: absCwd,
    applied_branch: targetBranch,
    rollback_ref: rollbackRef,
    rollback_stash: stashCreated ? `hivra-move-rollback-${shortId}` : null,
    state: "active",
    resume_command: restoredSession?.resumeCommand || null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  saveLocalMoveRecord(record, { homeDir });
  return { ok: true, operation: record, restoredSession };
}

export function rollbackLocalMove(moveId, { homeDir = os.homedir() } = {}) {
  const dir = resolveMovesDir(homeDir);
  const filePath = path.join(dir, `${moveId}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Move record "${moveId}" not found.`);
  }
  const record = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const cwd = record.local_workspace_path;
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Local workspace "${cwd}" no longer exists.`);
  }

  if (record.rollback_ref) {
    if (String(record.rollback_ref).startsWith("-")) {
      throw new Error("Invalid rollback_ref");
    }
    gitExec(cwd, ["reset", "--hard", "HEAD"]);
    gitExec(cwd, ["clean", "-fd"]);
    gitExec(cwd, ["checkout", record.rollback_ref]);
  }
  if (record.rollback_stash) {
    const stashList = gitExec(cwd, ["stash", "list"], { allowFail: true });
    const matchLine = stashList
      .split(/\r?\n/)
      .find((line) => line.includes(record.rollback_stash));
    if (matchLine) {
      const stashRef = matchLine.split(":")[0].trim();
      gitExec(cwd, ["stash", "pop", stashRef]);
    }
  }

  record.state = "rolled_back";
  record.updated_at = new Date().toISOString();
  saveLocalMoveRecord(record, { homeDir });
  return { ok: true, operation: record };
}

export async function moveToLocal({
  hubClient = null,
  moveId = null,
  computerId = null,
  remoteCwd = "/workspace",
  runtime = "claude-code",
  mode = "transfer",
  cwd = process.cwd(),
  homeDir = os.homedir(),
  applyMode = "branch",
  bundleBase64 = null,
} = {}) {
  if (mode === "delegate") {
    const delegationPath = resolveDelegationFilePath(homeDir);
    let prev = null;
    if (fs.existsSync(delegationPath)) {
      try {
        prev = JSON.parse(fs.readFileSync(delegationPath, "utf8"));
      } catch {
        prev = null;
      }
      fs.unlinkSync(delegationPath);
    }
    return {
      ok: true,
      mode: "delegate",
      cleared: Boolean(prev),
      previous: prev,
    };
  }

  let effectiveBundle = bundleBase64;
  if (!effectiveBundle && hubClient && moveId) {
    const res = await hubClient.request(
      `/api/agent-network/moves/${encodeURIComponent(moveId)}?includeBundle=1`,
    );
    effectiveBundle = res?.bundle ?? res?.data?.bundle ?? null;
  }

  if (!effectiveBundle && hubClient && typeof hubClient.execOnCloudComputer === "function") {
    const resolvedComputer =
      computerId ||
      listLocalMoveRecords({ homeDir }).find((m) => m.target_computer_id && m.target_computer_id !== "auto")
        ?.target_computer_id;
    if (resolvedComputer) {
      const packScript = buildRemotePackNodeScript(remoteCwd, runtime);
      const execRes = await hubClient.execOnCloudComputer(resolvedComputer, {
        argv: ["node", "-e", packScript],
        timeoutMs: 60_000,
      });
      const rawOut = String(execRes?.result?.stdout || execRes?.stdout || "").trim();
      const lastLine = rawOut.split(/\r?\n/).filter(Boolean).pop() || "";
      try {
        const parsed = JSON.parse(lastLine);
        if (parsed?.bundleBase64) effectiveBundle = parsed.bundleBase64;
      } catch {
        // Ignore unparseable remote stdout and fall through to error
      }
    }
  }

  if (!effectiveBundle) {
    throw new Error("No cloud move bundle available. Pass --computer <id> or --move-id <id> from an active cloud move.");
  }

  const applied = applyCloudBundleLocally({
    bundleBase64: effectiveBundle,
    cwd,
    homeDir,
    applyMode,
  });

  if (hubClient && moveId) {
    await hubClient
      .updateSessionMove(moveId, {
        state: "active",
        resume_command: applied.operation.resume_command,
        purge_bundle: true,
      })
      .catch(() => {});
  }

  return applied;
}
