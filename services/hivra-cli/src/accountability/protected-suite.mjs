import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { scrubSecretsFromText } from "../../../hivra-agent-link/src/capture-hook.mjs";
import { TEST_FILE_RX } from "./diff-audit.mjs";
import { saveEvidenceReceipt } from "./evidence.mjs";
import { recordFailurePattern } from "./failure-ledger.mjs";
import {
  captureWorkspaceStamp,
  loadOrCreateIntegrityKey,
  lockFileReadOnly,
  resolveAccountabilityDir,
  sanitizeIdSegment,
  sha256Hex,
  signRecord,
  verifySignedRecord,
  writeFileAtomic,
} from "./storage.mjs";

function suiteDirForRepo(baseDir, repoSlug) {
  return path.join(baseDir, "suites", sanitizeIdSegment(repoSlug, "workspace"));
}

function suiteManifestPath(suiteDir) {
  return path.join(suiteDir, "manifest.json");
}

function walkFilesRelative(rootDir, current = "", { rejectSymlinks = false } = {}) {
  const results = [];
  const fullDir = current ? path.join(rootDir, current) : rootDir;
  for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const rel = current ? path.posix.join(current, entry.name) : entry.name;
    const full = path.join(fullDir, entry.name);
    if (entry.isSymbolicLink()) {
      if (rejectSymlinks) throw new Error(`PROTECTED_SUITE_TAMPERED: unexpected symlink detected (${rel}).`);
      continue;
    }
    if (entry.isDirectory()) {
      results.push(...walkFilesRelative(rootDir, rel, { rejectSymlinks }));
    } else if (entry.isFile()) {
      results.push({ rel, full });
    }
  }
  return results.sort((a, b) => a.rel.localeCompare(b.rel));
}

function makeWritableRecursive(dir) {
  if (!fs.existsSync(dir)) return;
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    // Best-effort.
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      makeWritableRecursive(full);
    } else {
      try {
        fs.chmodSync(full, 0o600);
      } catch {
        // Best-effort.
      }
    }
  }
}

export function registerProtectedSuite({
  cwd = process.cwd(),
  sourceDir,
  command,
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const absSource = path.resolve(String(sourceDir || ""));
  if (!sourceDir || !fs.existsSync(absSource) || !fs.statSync(absSource).isDirectory()) {
    throw new Error(`Protected suite source directory not found: ${sourceDir}`);
  }
  const cleanCmd = String(command || "").trim();
  if (!cleanCmd) {
    throw new Error("Protected suite registration requires a test 'command'.");
  }

  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const suiteDir = suiteDirForRepo(baseDir, stamp.repoSlug);
  const filesDir = path.join(suiteDir, "files");

  if (fs.existsSync(suiteDir)) {
    makeWritableRecursive(suiteDir);
    fs.rmSync(suiteDir, { recursive: true, force: true });
  }
  fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });

  const fileHashes = {};
  for (const item of walkFilesRelative(absSource)) {
    const dest = path.join(filesDir, item.rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    const content = fs.readFileSync(item.full);
    fs.writeFileSync(dest, content, { mode: 0o600 });
    lockFileReadOnly(dest);
    fileHashes[item.rel] = sha256Hex(content.toString("binary"));
  }

  const manifest = signRecord(
    {
      schemaVersion: 1,
      repoSlug: stamp.repoSlug,
      command: cleanCmd,
      fileHashes,
      registeredAt: new Date().toISOString(),
    },
    key,
  );
  writeFileAtomic(suiteManifestPath(suiteDir), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  lockFileReadOnly(suiteManifestPath(suiteDir));

  return {
    ok: true,
    repoSlug: stamp.repoSlug,
    suiteDir,
    fileCount: Object.keys(fileHashes).length,
    manifest,
  };
}

export function hasRegisteredProtectedSuite({
  cwd = process.cwd(),
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const stamp = captureWorkspaceStamp(cwd);
  return fs.existsSync(suiteManifestPath(suiteDirForRepo(baseDir, stamp.repoSlug)));
}

export function verifyProtectedSuiteIntegrity({
  cwd = process.cwd(),
  accountabilityDir,
  cliDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const baseDir = resolveAccountabilityDir({ accountabilityDir, cliDir, homeDir, env });
  const key = loadOrCreateIntegrityKey(baseDir, hmacKey);
  const stamp = captureWorkspaceStamp(cwd);
  const suiteDir = suiteDirForRepo(baseDir, stamp.repoSlug);
  const mPath = suiteManifestPath(suiteDir);
  if (!fs.existsSync(mPath)) return { exists: false, valid: false, error: "No protected suite registered." };

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(mPath, "utf8"));
  } catch {
    return { exists: true, valid: false, tampered: true, error: "PROTECTED_SUITE_TAMPERED: manifest unreadable." };
  }
  const check = verifySignedRecord(manifest, key);
  if (!check.valid) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: `PROTECTED_SUITE_TAMPERED: manifest HMAC mismatch (${check.reason}).`,
    };
  }

  const filesDir = path.join(suiteDir, "files");
  const expected = manifest.fileHashes || {};
  let actualItems = [];
  try {
    actualItems = fs.existsSync(filesDir) ? walkFilesRelative(filesDir, "", { rejectSymlinks: true }) : [];
  } catch (err) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const actualMap = new Map(actualItems.map((i) => [i.rel, i.full]));

  if (actualMap.size !== Object.keys(expected).length) {
    return {
      exists: true,
      valid: false,
      tampered: true,
      error: "PROTECTED_SUITE_TAMPERED: file count changed inside protected suite directory.",
    };
  }
  for (const [rel, expectedHash] of Object.entries(expected)) {
    const full = actualMap.get(rel);
    if (!full) {
      return {
        exists: true,
        valid: false,
        tampered: true,
        error: `PROTECTED_SUITE_TAMPERED: protected test file missing (${rel}).`,
      };
    }
    const actualHash = sha256Hex(fs.readFileSync(full).toString("binary"));
    if (actualHash !== expectedHash) {
      return {
        exists: true,
        valid: false,
        tampered: true,
        error: `PROTECTED_SUITE_TAMPERED: protected test file modified (${rel}).`,
      };
    }
  }
  return { exists: true, valid: true, tampered: false, suiteDir, filesDir, manifest };
}

export function runProtectedSuite({
  cwd = process.cwd(),
  timeoutMs = 120_000,
  contractId = null,
  requirementIds = [],
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const integrity = verifyProtectedSuiteIntegrity({ cwd, accountabilityDir, cliDir, homeDir, env, hmacKey });
  if (!integrity.exists) {
    return { ok: false, error: integrity.error };
  }
  if (!integrity.valid) {
    recordFailurePattern({
      cwd,
      category: "protected_tamper",
      description: integrity.error,
      pathGlobs: ["**"],
      localMemoryDir,
      homeDir,
      env,
    });
    return { ok: false, tampered: true, error: integrity.error };
  }

  const shellBin = process.platform === "win32" ? env?.ComSpec || "cmd.exe" : "/bin/sh";
  const shellFlag = process.platform === "win32" ? "/c" : "-c";
  const startedAt = Date.now();
  let exitCode = 0;
  let stdout = "";
  let stderr = "";
  const childEnv = {
    ...env,
    HIVRA_TARGET_REPO: path.resolve(cwd),
    HIVRA_PROTECTED_SUITE_DIR: integrity.filesDir,
  };
  delete childEnv.NODE_TEST_CONTEXT;
  try {
    stdout = execFileSync(shellBin, [shellFlag, integrity.manifest.command], {
      cwd: path.resolve(cwd),
      env: childEnv,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    exitCode = typeof err?.status === "number" ? err.status : 1;
    stdout = String(err?.stdout || "");
    stderr = String(err?.stderr || err?.message || "");
  }
  const durationMs = Date.now() - startedAt;
  const passed = exitCode === 0;

  const saved = saveEvidenceReceipt({
    cwd,
    kind: "protected_suite",
    producer: "runProtectedSuite",
    claimType: "no_regressions",
    status: passed ? "passed" : "failed",
    execution: {
      command: scrubSecretsFromText(integrity.manifest.command),
      exitCode,
      durationMs,
      stdoutTail: scrubSecretsFromText(stdout).slice(-1500),
      stderrTail: scrubSecretsFromText(stderr).slice(-1500),
    },
    contractId,
    requirementIds,
    accountabilityDir,
    cliDir,
    homeDir,
    env,
    hmacKey,
  });

  return {
    ok: passed,
    exitCode,
    receipt: saved.receipt,
    receiptPath: saved.receiptPath,
  };
}

const MUTATION_OPERATORS = [
  { name: "strict-eq", find: /===/, replace: "!==" },
  { name: "strict-neq", find: /!==/, replace: "===" },
  { name: "gte-to-lt", find: />=/, replace: "<" },
  { name: "lte-to-gt", find: /<=/, replace: ">" },
  { name: "and-to-or", find: /&&/, replace: "||" },
  { name: "or-to-and", find: /\|\|/, replace: "&&" },
  { name: "return-true", find: /\breturn\s+true\b/, replace: "return false" },
  { name: "return-false", find: /\breturn\s+false\b/, replace: "return true" },
  { name: "py-return-true", find: /\breturn\s+True\b/, replace: "return False" },
  { name: "py-return-false", find: /\breturn\s+False\b/, replace: "return True" },
];

function collectChangedProductionMutationSites(repoRoot, maxMutants, headSha = "") {
  let diffText = "";
  try {
    const diffArgs =
      headSha === "unborn"
        ? ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "--cached", "--unified=0"]
        : ["-c", "core.quotePath=false", "-c", "diff.noprefix=false", "-c", "diff.mnemonicPrefix=false", "diff", "HEAD", "--unified=0"];
    diffText = execFileSync("git", diffArgs, {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    diffText = "";
  }

  const sites = [];
  let currentFile = "";
  let lineNum = 0;
  let inHunk = false;

  const tryAddSite = (file, lineNo, body) => {
    if (sites.length >= maxMutants) return;
    const trimmed = body.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) return;
    if (/^import\b|^export\s+type\b|^const\s+\w+\s*=\s*require\b/.test(trimmed)) return;
    for (const op of MUTATION_OPERATORS) {
      if (op.find.test(body)) {
        const mutated = body.replace(op.find, op.replace);
        if (mutated !== body) {
          sites.push({ file, lineNumber: lineNo, operator: op.name, original: body, mutated });
          return;
        }
      }
    }
  };

  for (const line of diffText.split("\n")) {
    if (line.startsWith("diff --git ")) {
      currentFile = "";
      inHunk = false;
      continue;
    }
    if (!inHunk && line.startsWith("+++ b/")) {
      currentFile = line.slice(6).trim();
      lineNum = 0;
      continue;
    }
    if (line.startsWith("@@ ")) {
      const m = line.match(/\+(\d+)/);
      if (m) lineNum = Number(m[1]) - 1;
      inHunk = true;
      continue;
    }
    if (!inHunk || !currentFile) continue;
    if (line.startsWith("+")) {
      lineNum += 1;
      if (!TEST_FILE_RX.test(currentFile) && /\.(?:[cm]?[jt]sx?|py)$/i.test(currentFile)) {
        tryAddSite(currentFile, lineNum, line.slice(1));
      }
    }
  }

  if (sites.length < maxMutants) {
    try {
      const porcelain = execFileSync("git", ["status", "--porcelain=v1", "-z", "-uall"], {
        cwd: repoRoot,
        encoding: "utf8",
        timeout: 4000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      for (const rec of porcelain.split("\0").filter(Boolean)) {
        if (!rec.startsWith("?? ")) continue;
        const rel = rec.slice(3);
        if (TEST_FILE_RX.test(rel) || !/\.(?:[cm]?[jt]sx?|py)$/i.test(rel)) continue;
        const abs = path.join(repoRoot, rel);
        const st = fs.statSync(abs);
        if (!st.isFile() || st.size > 128 * 1024) continue;
        const lines = fs.readFileSync(abs, "utf8").split("\n");
        for (let i = 0; i < lines.length && sites.length < maxMutants; i += 1) {
          tryAddSite(rel, i + 1, lines[i]);
        }
      }
    } catch {
      // Best-effort.
    }
  }

  return sites;
}

function copyWorkspaceForMutation(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === ".next" || entry.name === "dist" || entry.name === "target") continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.name === "node_modules") {
      try {
        fs.symlinkSync(src, dst, "junction");
      } catch {
        // Best-effort.
      }
      continue;
    }
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyWorkspaceForMutation(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

export function runDiffMutationProbe({
  cwd = process.cwd(),
  testCommand = "",
  maxMutants = 5,
  timeoutMs = 30_000,
  accountabilityDir,
  cliDir,
  localMemoryDir,
  homeDir = os.homedir(),
  env = process.env,
  hmacKey,
} = {}) {
  const cleanCmd = String(testCommand || "").trim();
  if (!cleanCmd) {
    throw new Error("Mutation probe requires a 'testCommand'.");
  }
  const stamp = captureWorkspaceStamp(cwd);
  const sites = collectChangedProductionMutationSites(stamp.repoRoot, Math.max(1, Math.min(10, Number(maxMutants) || 5)), stamp.headSha);
  if (sites.length === 0) {
    const savedNoSites = saveEvidenceReceipt({
      cwd,
      kind: "mutation_probe",
      producer: "runDiffMutationProbe",
      claimType: "tests_pass",
      status: "passed",
      execution: {
        command: scrubSecretsFromText(cleanCmd),
        exitCode: 0,
        durationMs: 0,
        passedCount: 0,
        failedCount: 0,
        skippedCount: 0,
        stdoutTail: "No mutable changed production operators detected in current diff.",
        stderrTail: "",
      },
      meta: { skipped: true, totalMutants: 0, caught: 0, survived: 0, mutationScore: 1 },
      accountabilityDir,
      cliDir,
      homeDir,
      env,
      hmacKey,
    });
    return {
      ok: true,
      skipped: true,
      reason: "No mutable changed production lines detected in current diff.",
      totalMutants: 0,
      caught: 0,
      survived: 0,
      receipt: savedNoSites.receipt,
    };
  }

  const shellBin = process.platform === "win32" ? env?.ComSpec || "cmd.exe" : "/bin/sh";
  const shellFlag = process.platform === "win32" ? "/c" : "-c";
  const tmpCopy = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-mutate-"));
  const runCmd = () => {
    try {
      const childEnv = { ...env };
      delete childEnv.NODE_TEST_CONTEXT;
      execFileSync(shellBin, [shellFlag, cleanCmd], {
        cwd: tmpCopy,
        env: childEnv,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return true;
    } catch {
      return false;
    }
  };

  try {
    copyWorkspaceForMutation(stamp.repoRoot, tmpCopy);
    if (!runCmd()) {
      return {
        ok: false,
        error: "Baseline test command failed before applying mutations; fix tests first.",
        totalMutants: sites.length,
        caught: 0,
        survived: 0,
      };
    }

    let caught = 0;
    let survived = 0;
    const details = [];

    for (const site of sites) {
      const target = path.join(tmpCopy, site.file);
      if (!fs.existsSync(target)) continue;
      const originalFile = fs.readFileSync(target, "utf8");
      const lines = originalFile.split("\n");
      const idx = site.lineNumber - 1;
      if (idx < 0 || idx >= lines.length || lines[idx] !== site.original) continue;

      lines[idx] = site.mutated;
      fs.writeFileSync(target, lines.join("\n"), "utf8");
      const testsStillPassed = runCmd();
      fs.writeFileSync(target, originalFile, "utf8");

      if (testsStillPassed) {
        survived += 1;
        details.push({ ...site, outcome: "survived" });
      } else {
        caught += 1;
        details.push({ ...site, outcome: "caught" });
      }
    }

    const totalTested = caught + survived;
    const theaterDetected = totalTested > 0 && caught === 0;
    const score = totalTested > 0 ? Number((caught / totalTested).toFixed(2)) : 1;

    if (theaterDetected) {
      recordFailurePattern({
        cwd,
        category: "theater_tests",
        description: `All ${totalTested} diff mutations survived without failing tests (${cleanCmd}).`,
        pathGlobs: Array.from(new Set(sites.map((s) => s.file))),
        localMemoryDir,
        homeDir,
        env,
      });
    }

    const saved = saveEvidenceReceipt({
      cwd,
      kind: "mutation_probe",
      producer: "runDiffMutationProbe",
      claimType: "tests_pass",
      status: theaterDetected ? "failed" : "passed",
      execution: {
        command: scrubSecretsFromText(cleanCmd),
        exitCode: theaterDetected ? 1 : 0,
        durationMs: 0,
        passedCount: caught,
        failedCount: survived,
        skippedCount: 0,
        stdoutTail: `Mutation probe: caught ${caught}/${totalTested} mutants (score=${score})`,
        stderrTail: theaterDetected ? "THEATER_TESTS_DETECTED: 0 mutants caught." : "",
      },
      meta: { totalMutants: totalTested, caught, survived, mutationScore: score },
      accountabilityDir,
      cliDir,
      homeDir,
      env,
      hmacKey,
    });

    return {
      ok: !theaterDetected,
      theaterTestsDetected: theaterDetected,
      totalMutants: totalTested,
      caught,
      survived,
      mutationScore: score,
      details,
      receipt: saved.receipt,
      error: theaterDetected
        ? `THEATER_TESTS_DETECTED: 0/${totalTested} mutations to changed production code broke the test suite. Strengthen assertions to test real behavior.`
        : null,
    };
  } finally {
    fs.rmSync(tmpCopy, { recursive: true, force: true });
  }
}
