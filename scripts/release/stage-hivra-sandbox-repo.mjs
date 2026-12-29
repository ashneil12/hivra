#!/usr/bin/env node
/**
 * Deterministic local staging & hygiene verification for the standalone
 * open-source repository `ashneil12/hivra-sandbox` (Apache-2.0).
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
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inspectPublicTree } from "./public-tree-hygiene.mjs";

const REPO_ROOT = realpathSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../.."));
const EXPECTED_APACHE_LICENSE_SHA256 =
  "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30";

// Pinned GitHub Action SHAs matching `.github/workflows/public-release-safety.yml`
const PINNED_CHECKOUT_ACTION = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1";
const PINNED_SETUP_NODE_ACTION = "actions/setup-node@820762786026740c76f36085b0efc47a31fe5020 # v7.0.0";

const USER_FACING_COPY_FILES = new Set(["README.md", "SECURITY.md", "package.json", "src/cli.mjs"]);

const FORBIDDEN_STANDALONE_STRINGS = Object.freeze([
  { label: "private-managed-repo-ref", pattern: /\bashneil12\/hivra-cloud\b/i },
  { label: "canary-managed-domain", pattern: /\bhermesos\.cloud\b/i },
  { label: "internal-host-identifier", pattern: /(?<![A-Za-z0-9])pve\d+(?![A-Za-z0-9])|\bVM\s*\d{3,5}\b/i },
  { label: "internal-sandbox-engine-in-copy", pattern: /\bgvisor\b|\brunsc\b|\bfirecracker\b|\bkata\b/i, onlyFiles: USER_FACING_COPY_FILES },
  { label: "em-dash-in-copy", pattern: /\u2014/, onlyFiles: USER_FACING_COPY_FILES },
  { label: "commercial-billing-route", pattern: /\/api\/billing\b|\/api\/ops\b|\/api\/webhooks\/(?:stripe|clerk|apple)\b/i },
  { label: "license-name-in-marketing-readme", pattern: /\bApache[- ]2\.0\b/i, onlyFiles: new Set(["README.md"]) },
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
    if (lstat.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") {
        throw new Error(`Refusing unexpected directory "${entry.name}" in standalone source tree.`);
      }
      collectRegularFiles(baseDir, abs, acc);
    } else if (lstat.isFile()) {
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
    "        run: node bin/hivra-sandbox.mjs providers --json",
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
  const violations = [];
  for (const rel of relPaths) {
    const abs = path.join(stageDir, rel);
    const bytes = readFileSync(abs);
    if (bytes.includes(0)) continue;
    const text = bytes.toString("utf8");
    for (const rule of FORBIDDEN_STANDALONE_STRINGS) {
      if (rule.onlyFiles && !rule.onlyFiles.has(rel)) continue;
      if (rule.exemptFiles && rule.exemptFiles.has(rel)) continue;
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
} = {}) {
  const stageDir = assertSafeStageDir(sourceRoot, outDir);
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
  mkdirSync(stageDir, { recursive: true });

  const stagedEntries = [];
  const writeStaged = (rel, bytes, mode = 0o644) => {
    const target = path.join(stageDir, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, bytes);
    chmodSync(target, mode);
    stagedEntries.push({ path: rel, bytes: bytes.length, sha256: sha256(bytes), mode: mode.toString(8) });
  };

  for (const file of sourceFiles) {
    writeStaged(file.rel, readFileSync(file.abs), file.mode);
  }
  writeStaged("LICENSE", licenseBytes, 0o644);
  writeStaged("SECURITY.md", Buffer.from(buildStandaloneSecurityMd(), "utf8"), 0o644);
  writeStaged(".gitignore", Buffer.from(buildStandaloneGitignore(), "utf8"), 0o644);
  writeStaged(".github/workflows/ci.yml", Buffer.from(buildStandaloneCiWorkflow(), "utf8"), 0o644);

  stagedEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifestHash = sha256(Buffer.from(JSON.stringify(stagedEntries), "utf8"));

  // Initialize local-only git index (zero remotes, zero push) so inspectPublicTree verifies exact tracked files
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Hivra Release Staging",
    GIT_AUTHOR_EMAIL: "noreply@hivra.cloud",
    GIT_COMMITTER_NAME: "Hivra Release Staging",
    GIT_COMMITTER_EMAIL: "noreply@hivra.cloud",
  };
  execFileSync("git", ["-C", stageDir, "init", "-b", "main"], { stdio: "pipe", env: gitEnv });
  execFileSync("git", ["-C", stageDir, "add", "."], { stdio: "pipe", env: gitEnv });

  const hygieneFindings = inspectPublicTree(stageDir, { allowPrivateManagedPaths: false });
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
    execFileSync("npm", ["test"], { cwd: stageDir, stdio: "pipe" });
    testStatus = "pass";
    const cliOut = execFileSync("node", ["bin/hivra-sandbox.mjs", "providers", "--json"], {
      cwd: stageDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cliJson = JSON.parse(cliOut);
    if (!cliJson.ok || !Array.isArray(cliJson.providers) || cliJson.providers.length !== 6) {
      throw new Error("Standalone CLI providers smoke check failed.");
    }
    cliSmokeStatus = "pass";
    execFileSync("npm", ["pack", "--dry-run"], { cwd: stageDir, stdio: "pipe" });
    packStatus = "pass";
  }

  const manifest = {
    schemaVersion: 1,
    targetRepo: "ashneil12/hivra-sandbox",
    publishHold: true,
    remotesConfigured: 0,
    fileCount: stagedEntries.length,
    manifestSha256: manifestHash,
    checks: {
      publicTreeHygiene: "pass",
      forbiddenStrings: "pass",
      gitleaks: gitleaksStatus,
      npmTest: testStatus,
      cliSmoke: cliSmokeStatus,
      npmPackDryRun: packStatus,
    },
    files: stagedEntries,
  };

  return { stageDir, manifest };
}

function main() {
  const args = process.argv.slice(2);
  let outDir = "";
  let verify = true;
  let requireGitleaks = true;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--out" && args[i + 1]) {
      outDir = args[i + 1];
      i += 1;
    } else if (args[i] === "--no-verify") {
      verify = false;
    } else if (args[i] === "--verify") {
      verify = true;
    } else if (args[i] === "--allow-missing-gitleaks") {
      requireGitleaks = false;
    }
  }
  const result = stageHivraSandboxRepo({ outDir, verify, requireGitleaks });
  console.log(JSON.stringify({ ok: true, ...result.manifest }, null, 2));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main();
}
