#!/usr/bin/env node
/**
 * Deterministic local staging & hygiene verification for the standalone
 * open-source repository `hivra-cloud/hivra-sandbox` (Apache-2.0).
 *
 * STRICT PUBLISH HOLD:
 * This script stages and verifies the standalone repository strictly inside a
 * local output directory outside the source repository. It NEVER creates a
 * GitHub repository, NEVER configures a git remote, NEVER runs `git push`,
 * and NEVER runs `npm publish`.
 */

import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectPublicTree } from "./public-tree-hygiene.mjs";

const REPO_ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const EXPECTED_APACHE_LICENSE_SHA256 =
  "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";
const MAX_DEMO_GIF_BYTES = 3 * 1024 * 1024;
const MAX_HERO_PNG_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_DIMENSION = 16384;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IHDR_TYPE = Buffer.from("IHDR", "ascii");

// Pinned GitHub Action SHAs matching `.github/workflows/public-release-safety.yml`
const PINNED_CHECKOUT_ACTION = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const PINNED_SETUP_NODE_ACTION = "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0";

const USER_FACING_COPY_FILES = new Set([
  "README.md",
  "SECURITY.md",
  "package.json",
  "src/cli.mjs",
  "src/help-docs.mjs",
  "src/cli-ergonomics.mjs",
  "bin/hivra-sandbox.mjs",
]);

const FORBIDDEN_STANDALONE_STRINGS = Object.freeze([
  { label: "private-managed-repo-ref", pattern: /\bashneil12\/hivra-cloud\b/i },
  { label: "canary-managed-domain", pattern: /\bhermesos\.cloud\b/i },
  { label: "internal-host-identifier", pattern: /(?<![A-Za-z0-9])pve\d+(?![A-Za-z0-9])|\bVM\s*\d{3,5}\b/i },
  { label: "internal-sandbox-engine-in-copy", pattern: /\bgvisor\b|\brunsc\b|\bfirecracker\b|\bkata\b/i, onlyFiles: USER_FACING_COPY_FILES },
  { label: "em-dash-in-copy", pattern: /\u2014/, onlyFiles: USER_FACING_COPY_FILES },
  { label: "commercial-billing-route", pattern: /\/api\/billing\b|\/api\/ops\b|\/api\/webhooks\/(?:stripe|clerk|apple)\b/i },
  { label: "public-domain-in-copy", pattern: /\bpublic domain\b/i, onlyFiles: USER_FACING_COPY_FILES },
  { label: "license-name-in-marketing-readme", pattern: /\bApache[- ]2\.0\b|\bApache\s+License\b|\bApache\b|\bMIT\b/i, onlyFiles: new Set(["README.md"]) },
  {
    label: "unpublished-npx-package-in-copy",
    pattern: /\b(?:npx\s+(?:(?:-y|--yes)\s+)?|npm\s+(?:i|install)\s+(?:-g|--global)\s+)@hivra\/[a-z0-9-]+/i,
    onlyFiles: USER_FACING_COPY_FILES,
  },
]);

const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MEDIA_FORBIDDEN_LITERALS = Object.freeze([
  { label: "private-repo-in-media", pattern: /ashneil12\/hivra-cloud/i },
  { label: "hermesos-domain-in-media", pattern: /hermesos\.cloud/i },
  { label: "private-key-in-media", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
]);

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function isInside(parent, candidate) {
  const rel = path.relative(parent, candidate);
  return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function pathExistsIncludingSymlink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

function isDocsAssetMediaPath(rel) {
  const normalized = String(rel || "").replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (!normalized.startsWith("docs/assets/") || parts.some((p) => !p || p === "." || p === "..")) {
    return false;
  }
  const lower = normalized.toLowerCase();
  return (
    lower.endsWith(".gif") ||
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp")
  );
}

export function isVerifiedMediaAsset(rel, bytes) {
  const normalized = String(rel || "").replace(/\\/g, "/");
  if (!isDocsAssetMediaPath(normalized) || !Buffer.isBuffer(bytes) || bytes.length < 12) {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".gif")) {
    if (bytes.length < 14 || bytes.length > MAX_DEMO_GIF_BYTES || bytes[bytes.length - 1] !== 0x3b) {
      return false;
    }
    const hdr = bytes.subarray(0, 6).toString("ascii");
    if (hdr !== "GIF87a" && hdr !== "GIF89a") return false;
    const width = bytes.readUInt16LE(6);
    const height = bytes.readUInt16LE(8);
    return width > 0 && width <= MAX_MEDIA_DIMENSION && height > 0 && height <= MAX_MEDIA_DIMENSION;
  }
  if (lower.endsWith(".png")) {
    if (
      bytes.length < 45 ||
      bytes.length > MAX_HERO_PNG_BYTES ||
      !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
      bytes.readUInt32BE(8) !== 13 ||
      !bytes.subarray(12, 16).equals(PNG_IHDR_TYPE) ||
      !bytes.subarray(bytes.length - 12).equals(PNG_IEND_CHUNK)
    ) {
      return false;
    }
    const width = bytes.readUInt32BE(16);
    const height = bytes.readUInt32BE(20);
    return width > 0 && width <= MAX_MEDIA_DIMENSION && height > 0 && height <= MAX_MEDIA_DIMENSION;
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return (
      bytes.length <= MAX_HERO_PNG_BYTES &&
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9
    );
  }
  if (lower.endsWith(".webp")) {
    return (
      bytes.length <= MAX_HERO_PNG_BYTES &&
      bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
      bytes.subarray(8, 12).toString("ascii") === "WEBP" &&
      bytes.readUInt32LE(4) === bytes.length - 8
    );
  }
  return false;
}

export function assertSafeStageDir(sourceRoot, requestedDir) {
  if (!requestedDir || typeof requestedDir !== "string") {
    throw new Error("Stage output directory is required (--out <dir>).");
  }
  const abs = path.resolve(requestedDir);
  const parent = path.dirname(abs);
  if (!existsSync(parent) || !statSync(parent).isDirectory()) {
    throw new Error(`Stage output parent directory does not exist: ${parent}`);
  }
  const realParent = realpathSync(parent);
  const resolved = path.join(realParent, path.basename(abs));
  if (isInside(realpathSync(sourceRoot), resolved)) {
    throw new Error("Refusing to stage standalone repo inside the source repository.");
  }
  if (pathExistsIncludingSymlink(resolved)) {
    throw new Error(`Stage output directory already exists (or is a symlink); choose a fresh directory: ${resolved}`);
  }
  return resolved;
}

function collectRegularFiles(baseDir, currentDir = baseDir, acc = []) {
  const entries = readdirSync(currentDir, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    const lstat = lstatSync(abs);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing symlink in standalone source tree: ${path.relative(baseDir, abs)}`);
    }
    if (entry.name === "node_modules" || entry.name === ".git") {
      throw new Error(`Refusing unexpected "${entry.name}" entry in standalone source tree.`);
    }
    if (lstat.isDirectory()) {
      collectRegularFiles(baseDir, abs, acc);
    } else if (lstat.isFile()) {
      if (entry.name === ".DS_Store") continue;
      acc.push({
        rel: path.relative(baseDir, abs).replaceAll("\\", "/"),
        abs,
        mode: lstat.mode & 0o111 ? 0o755 : 0o644,
      });
    } else {
      throw new Error(`Refusing non-regular file in standalone source tree: ${abs}`);
    }
  }
  return acc;
}

function buildStandaloneCiWorkflow() {
  return [
    "name: CI",
    "",
    "on:",
    "  push:",
    "    branches: [main]",
    "  pull_request:",
    "",
    "permissions:",
    "  contents: read",
    "",
    "jobs:",
    "  verify:",
    "    name: Test and package",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 10",
    "    steps:",
    "      - name: Checkout",
    `        uses: ${PINNED_CHECKOUT_ACTION}`,
    "        with:",
    "          persist-credentials: false",
    "",
    "      - name: Setup Node",
    `        uses: ${PINNED_SETUP_NODE_ACTION}`,
    "        with:",
    "          node-version: 22",
    "",
    "      - name: Run security, conformance, and provider tests",
    "        run: npm test",
    "",
    "      - name: Verify CLI smoke check",
    "        run: |",
    "          node bin/hivra-sandbox.mjs --version --json",
    "          node bin/hivra-sandbox.mjs providers --json",
    "          node bin/hivra-sandbox.mjs tiers --json",
    "",
    "      - name: Verify npm package tarball",
    "        run: npm pack --dry-run",
    "",
  ].join("\n");
}

function buildStandaloneSecurityMd() {
  return [
    "# Security Policy",
    "",
    "Please report security vulnerabilities privately rather than opening a public issue.",
    "Include reproduction steps, affected provider or component, and impact.",
    "",
  ].join("\n");
}

function buildStandaloneGitignore() {
  return ["node_modules/", "*.tgz", ".DS_Store", ""].join("\n");
}

export function scanForbiddenStandaloneContent(stageDir, relPaths) {
  const realStageDir = realpathSync(stageDir);
  const violations = [];
  for (const rel of relPaths) {
    const normalizedRel = String(rel || "").replace(/\\/g, "/");
    const relParts = normalizedRel.split("/");
    if (
      !normalizedRel ||
      path.isAbsolute(normalizedRel) ||
      relParts.some((p) => !p || p === "." || p === "..")
    ) {
      violations.push({ path: rel, rule: "unexpected-binary-file" });
      continue;
    }
    const abs = path.resolve(realStageDir, normalizedRel);
    if (!isInside(realStageDir, abs) || !isInside(realStageDir, realpathSync(abs))) {
      violations.push({ path: rel, rule: "unexpected-binary-file" });
      continue;
    }
    const bytes = readFileSync(abs);
    if (isDocsAssetMediaPath(normalizedRel)) {
      if (!isVerifiedMediaAsset(normalizedRel, bytes)) {
        violations.push({ path: rel, rule: "invalid-media-asset" });
        if (!bytes.includes(0)) {
          const text = bytes.toString("utf8");
          for (const rule of FORBIDDEN_STANDALONE_STRINGS) {
            if (rule.onlyFiles && !rule.onlyFiles.has(normalizedRel)) continue;
            if (rule.exemptFiles && rule.exemptFiles.has(normalizedRel)) continue;
            if (rule.pattern.test(text)) {
              violations.push({ path: rel, rule: rule.label });
            }
          }
        }
        continue;
      }
      const latin1 = bytes.toString("latin1");
      for (const rule of MEDIA_FORBIDDEN_LITERALS) {
        if (rule.pattern.test(latin1)) {
          violations.push({ path: rel, rule: rule.label });
        }
      }
      continue;
    }
    if (bytes.includes(0)) {
      violations.push({ path: rel, rule: "unexpected-binary-file" });
      continue;
    }
    const text = bytes.toString("utf8");
    for (const rule of FORBIDDEN_STANDALONE_STRINGS) {
      if (rule.onlyFiles && !rule.onlyFiles.has(normalizedRel)) continue;
      if (rule.exemptFiles && rule.exemptFiles.has(normalizedRel)) continue;
      if (rule.pattern.test(text)) {
        violations.push({ path: rel, rule: rule.label });
      }
    }
  }
  return violations;
}

function runFailClosedGitleaks(stageDir, configPath, requireGitleaks) {
  const res = spawnSync(
    "gitleaks",
    [
      "dir",
      stageDir,
      "--config",
      configPath,
      "--redact=100",
      "--no-banner",
      "--no-color",
      "--log-level",
      "error",
      "--max-archive-depth",
      "2",
      "--max-decode-depth",
      "3",
    ],
    { encoding: "utf8" },
  );
  if (res.error?.code === "ENOENT") {
    if (requireGitleaks) {
      throw new Error("gitleaks binary is required for standalone release staging (install gitleaks or pass requireGitleaks: false).");
    }
    return "not-installed";
  }
  if (res.error) {
    throw new Error(`gitleaks execution failed: ${res.error.message}`);
  }
  if ((res.stderr || "").trim().length > 0) {
    throw new Error(`gitleaks reported a scan/parsing error on staged standalone repo: ${res.stderr.trim()}`);
  }
  if (res.status !== 0) {
    throw new Error(`gitleaks found secret leaks in staged standalone repo (exit ${res.status}).`);
  }
  return "pass";
}

export function stageHivraSandboxRepo({
  sourceRoot = REPO_ROOT,
  outDir,
  verify = true,
  runGitleaks = true,
  requireGitleaks = true,
  requireDemoGif = true,
} = {}) {
  let ephemeralParent = null;
  let stageDir = null;
  let createdStageDir = false;
  let succeeded = false;

  try {
    if (outDir) {
      stageDir = assertSafeStageDir(sourceRoot, outDir);
    } else if (verify) {
      ephemeralParent = mkdtempSync(path.join(os.tmpdir(), "hivra-sandbox-verify-"));
      stageDir = assertSafeStageDir(sourceRoot, path.join(ephemeralParent, "hivra-sandbox"));
    } else {
      throw new Error("Stage output directory is required (--out <dir>) unless --verify is used.");
    }

    const pkgRoot = path.join(sourceRoot, "services/hivra-sandbox");
    const rootLicensePath = path.join(sourceRoot, "LICENSE");

    if (lstatSync(pkgRoot).isSymbolicLink() || !lstatSync(pkgRoot).isDirectory()) {
      throw new Error("Standalone package root must be a regular directory (symlinks refused).");
    }
    if (lstatSync(rootLicensePath).isSymbolicLink() || !lstatSync(rootLicensePath).isFile()) {
      throw new Error("Root LICENSE must be a regular file (symlinks refused).");
    }

    const licenseBytes = readFileSync(rootLicensePath);
    if (sha256(licenseBytes) !== EXPECTED_APACHE_LICENSE_SHA256) {
      throw new Error("Root LICENSE digest does not match authoritative Apache-2.0 text.");
    }

    const sourceFiles = collectRegularFiles(pkgRoot);
    mkdirSync(stageDir);
    createdStageDir = true;

    const stagedByPath = new Map();
    const writeStaged = (rel, bytes, mode = 0o644) => {
      const target = path.join(stageDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      chmodSync(target, mode);
      stagedByPath.set(rel, { path: rel, bytes: bytes.length, sha256: sha256(bytes), mode: mode.toString(8) });
    };

    for (const file of sourceFiles) {
      writeStaged(file.rel, readFileSync(file.abs), file.mode);
    }
    writeStaged("LICENSE", licenseBytes, 0o644);
    writeStaged("SECURITY.md", Buffer.from(buildStandaloneSecurityMd(), "utf8"), 0o644);
    writeStaged(".gitignore", Buffer.from(buildStandaloneGitignore(), "utf8"), 0o644);
    writeStaged(".github/workflows/ci.yml", Buffer.from(buildStandaloneCiWorkflow(), "utf8"), 0o644);

    const stagedEntries = [...stagedByPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const manifestHash = sha256(Buffer.from(JSON.stringify(stagedEntries), "utf8"));

    if (requireDemoGif) {
      const demoEntry = stagedEntries.find((e) => e.path === "docs/assets/demo.gif");
      if (!demoEntry) {
        throw new Error("Standalone hivra-sandbox requires docs/assets/demo.gif to be staged.");
      }
      const demoBytes = readFileSync(path.join(stageDir, "docs/assets/demo.gif"));
      if (demoBytes.length > MAX_DEMO_GIF_BYTES) {
        throw new Error(`Staged docs/assets/demo.gif exceeds 3 MB limit (${demoBytes.length} bytes).`);
      }
      if (!isVerifiedMediaAsset("docs/assets/demo.gif", demoBytes)) {
        throw new Error("Staged docs/assets/demo.gif failed GIF magic-byte validation.");
      }
      const readmeText = readFileSync(path.join(stageDir, "README.md"), "utf8");
      if (!readmeText.includes("docs/assets/demo.gif")) {
        throw new Error("Standalone README.md must reference docs/assets/demo.gif.");
      }
      for (const heroRel of ["docs/assets/hero-dark.png", "docs/assets/hero-light.png"]) {
        const heroEntry = stagedEntries.find((e) => e.path === heroRel);
        if (!heroEntry) {
          throw new Error(`Standalone hivra-sandbox requires ${heroRel} to be staged.`);
        }
        const heroBytes = readFileSync(path.join(stageDir, heroRel));
        if (heroBytes.length > MAX_HERO_PNG_BYTES) {
          throw new Error(`Staged ${heroRel} exceeds 2 MB limit (${heroBytes.length} bytes).`);
        }
        if (!isVerifiedMediaAsset(heroRel, heroBytes)) {
          throw new Error(`Staged ${heroRel} failed PNG magic-byte validation.`);
        }
        if (!readmeText.includes(heroRel)) {
          throw new Error(`Standalone README.md must reference ${heroRel}.`);
        }
      }
    }

    const binEntry = stagedEntries.find((e) => e.path === "bin/hivra-sandbox.mjs");
    if (!binEntry || binEntry.mode !== "755") {
      throw new Error(`bin/hivra-sandbox.mjs must be staged with mode 755 (got ${binEntry?.mode || "missing"}).`);
    }

    // Initialize local-only git index (zero remotes, zero push) so inspectPublicTree verifies exact tracked files.
    // Scrub all caller GIT_* env vars, isolate git config, and pass --template= so running inside a git hook or
    // worktree never corrupts the caller's repo/index or runs external hooks.
    const gitEnv = { ...process.env };
    for (const key of Object.keys(gitEnv)) {
      if (key.startsWith("GIT_")) {
        delete gitEnv[key];
      }
    }
    gitEnv.GIT_CONFIG_NOSYSTEM = "1";
    gitEnv.GIT_CONFIG_GLOBAL = os.devNull;
    gitEnv.GIT_AUTHOR_NAME = "Hivra Release Staging";
    gitEnv.GIT_AUTHOR_EMAIL = "noreply@hivra.cloud";
    gitEnv.GIT_COMMITTER_NAME = "Hivra Release Staging";
    gitEnv.GIT_COMMITTER_EMAIL = "noreply@hivra.cloud";
    execFileSync("git", ["-C", stageDir, "init", "--template=", "-b", "main"], { stdio: "pipe", env: gitEnv });
    execFileSync("git", ["-C", stageDir, "add", "-f", "-A"], { stdio: "pipe", env: gitEnv });

    const savedGitEnv = new Map();
    for (const key of Object.keys(process.env)) {
      if (key.startsWith("GIT_")) {
        savedGitEnv.set(key, process.env[key]);
        delete process.env[key];
      }
    }
    process.env.GIT_CONFIG_NOSYSTEM = "1";
    process.env.GIT_CONFIG_GLOBAL = os.devNull;
    let hygieneFindings;
    try {
      hygieneFindings = inspectPublicTree(stageDir, { allowPrivateManagedPaths: false });
    } finally {
      delete process.env.GIT_CONFIG_NOSYSTEM;
      delete process.env.GIT_CONFIG_GLOBAL;
      for (const [key, val] of savedGitEnv.entries()) {
        process.env[key] = val;
      }
    }
    if (hygieneFindings.length > 0) {
      throw new Error(`public-tree-hygiene blocked standalone staging: ${JSON.stringify(hygieneFindings)}`);
    }

    const forbidden = scanForbiddenStandaloneContent(
      stageDir,
      stagedEntries.map((e) => e.path),
    );
    if (forbidden.length > 0) {
      throw new Error(`Forbidden content in standalone staging: ${JSON.stringify(forbidden)}`);
    }

    const gitleaksStatus = runGitleaks
      ? runFailClosedGitleaks(stageDir, path.join(sourceRoot, ".gitleaks.toml"), requireGitleaks)
      : "skipped";

    let testStatus = "skipped";
    let packStatus = "skipped";
    let cliSmokeStatus = "skipped";
    if (verify) {
      const cleanTestEnv = { ...process.env };
      delete cleanTestEnv.NODE_TEST_CONTEXT;
      execFileSync("npm", ["test"], { cwd: stageDir, stdio: "pipe", env: cleanTestEnv });
      testStatus = "pass";

      const versionJson = JSON.parse(
        execFileSync("node", ["bin/hivra-sandbox.mjs", "--version", "--json"], {
          cwd: stageDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: cleanTestEnv,
        }),
      );
      if (!versionJson.ok || typeof versionJson.version !== "string") {
        throw new Error("Standalone CLI --version smoke check failed.");
      }

      const cliOut = execFileSync("node", ["bin/hivra-sandbox.mjs", "providers", "--json"], {
        cwd: stageDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanTestEnv,
      });
      const cliJson = JSON.parse(cliOut);
      if (!cliJson.ok || !Array.isArray(cliJson.providers) || cliJson.providers.length !== 6) {
        throw new Error("Standalone CLI providers smoke check failed.");
      }

      const tiersJson = JSON.parse(
        execFileSync("node", ["bin/hivra-sandbox.mjs", "tiers", "--json"], {
          cwd: stageDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: cleanTestEnv,
        }),
      );
      if (!tiersJson.ok || !Array.isArray(tiersJson.tiers) || tiersJson.tiers.length !== 3) {
        throw new Error("Standalone CLI tiers smoke check failed.");
      }
      cliSmokeStatus = "pass";

      const packStdout = execFileSync("npm", ["pack", "--dry-run", "--json"], {
        cwd: stageDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        env: cleanTestEnv,
      });
      const packEntries = JSON.parse(packStdout);
      if (!Array.isArray(packEntries) || packEntries.length !== 1 || !Array.isArray(packEntries[0]?.files)) {
        throw new Error("Unexpected npm pack --dry-run --json output.");
      }
      const packedPaths = packEntries[0].files.map((f) => String(f.path || ""));
      const forbiddenPackPaths = packedPaths.filter(
        (p) =>
          /(?:^|\/)docs\/assets\//.test(p) ||
          p.startsWith(".github/") ||
          /(?:^|\/)test\//.test(p) ||
          /\.test\.[cm]?[jt]sx?$/.test(p),
      );
      if (forbiddenPackPaths.length > 0) {
        throw new Error(
          `npm pack tarball contains forbidden docs/assets, CI, or test files: ${JSON.stringify(forbiddenPackPaths)}`,
        );
      }
      for (const requiredPath of ["bin/hivra-sandbox.mjs", "src/cli.mjs", "README.md", "LICENSE"]) {
        if (!packedPaths.includes(requiredPath)) {
          throw new Error(`npm pack tarball missing required file: ${requiredPath}`);
        }
      }
      packStatus = "pass";
    }

    const manifest = {
      schemaVersion: 1,
      targetRepo: "hivra-cloud/hivra-sandbox",
      publishHold: true,
      remotesConfigured: 0,
      outDir: ephemeralParent ? null : stageDir,
      fileCount: stagedEntries.length,
      manifestSha256: manifestHash,
      checks: {
        publicTreeHygiene: "pass",
        forbiddenStrings: "pass",
        gitleaks: gitleaksStatus,
        demoGif: requireDemoGif ? "pass" : "skipped",
        npmTest: testStatus,
        cliSmoke: cliSmokeStatus,
        npmPackDryRun: packStatus,
      },
      files: stagedEntries,
    };

    succeeded = true;
    return { stageDir: ephemeralParent ? null : stageDir, manifest };
  } finally {
    if (ephemeralParent) {
      rmSync(ephemeralParent, { recursive: true, force: true });
    } else if (!succeeded && createdStageDir && stageDir) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

export function parseStageArgs(argv) {
  let outDir = "";
  let verify = true;
  let requireGitleaks = true;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--out") {
      const next = argv[i + 1];
      if (!next || next.trim() === "" || next.startsWith("-")) {
        throw new Error("Missing value for --out.");
      }
      outDir = next;
      i += 1;
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val || val.trim() === "" || val.startsWith("-")) {
        throw new Error("Missing value for --out.");
      }
      outDir = val;
    } else if (arg === "--no-verify") {
      verify = false;
    } else if (arg === "--verify" || arg === "--check") {
      verify = true;
    } else if (arg === "--allow-missing-gitleaks") {
      requireGitleaks = false;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(
        `Unsupported argument "${arg}". Usage: node scripts/release/stage-hivra-sandbox-repo.mjs [--out <dir>] [--verify|--no-verify] [--allow-missing-gitleaks]`,
      );
    }
  }

  return { outDir, verify, requireGitleaks, help };
}

function main() {
  const parsed = parseStageArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      [
        "Stage and verify standalone hivra-cloud/hivra-sandbox locally (STRICT PUBLISH HOLD: 0 remotes, 0 push).",
        "",
        "Usage:",
        "  node scripts/release/stage-hivra-sandbox-repo.mjs --verify",
        "  node scripts/release/stage-hivra-sandbox-repo.mjs --out <dir> [--verify|--no-verify] [--allow-missing-gitleaks]",
        "",
      ].join("\n"),
    );
    return;
  }
  const result = stageHivraSandboxRepo({
    outDir: parsed.outDir || undefined,
    verify: parsed.verify,
    requireGitleaks: parsed.requireGitleaks,
  });
  process.stdout.write(`${JSON.stringify({ ok: true, ...result.manifest }, null, 2)}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
