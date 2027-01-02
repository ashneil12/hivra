#!/usr/bin/env node
/**
 * Deterministic local staging & verification pipeline for the 7 standalone
 * open-source Hivra Suite repositories (Apache-2.0):
 *   1. hivra-cloud/hivra-memory
 *   2. hivra-cloud/hivra-drive
 *   3. hivra-cloud/hivra-fleet
 *   4. hivra-cloud/hivra-vault
 *   5. hivra-cloud/hivra-mesh
 *   6. hivra-cloud/hivra-beam
 *   7. hivra-cloud/hivra-verify
 *
 * STRICT EXTERNAL-PUBLISH HOLD:
 * This script stages and verifies standalone repositories strictly inside a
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

const USER_FACING_COPY_FILES = new Set(["README.md", "SECURITY.md", "package.json"]);

const FORBIDDEN_STANDALONE_STRINGS = Object.freeze([
  { label: "private-managed-repo-ref", pattern: /\bashneil12\/hivra-cloud\b/i },
  { label: "canary-managed-domain", pattern: /\bhermesos\.cloud\b/i },
  { label: "internal-host-identifier", pattern: /(?<![A-Za-z0-9])pve\d+(?![A-Za-z0-9])|\bVM\s*\d{3,5}\b/i },
  { label: "internal-sandbox-engine-in-copy", pattern: /\bgvisor\b|\brunsc\b|\bfirecracker\b|\bkata\b/i, onlyFiles: USER_FACING_COPY_FILES },
  { label: "em-dash-in-copy", pattern: /\u2014/, onlyFiles: USER_FACING_COPY_FILES },
  { label: "commercial-billing-route", pattern: /\/api\/billing\b|\/api\/ops\b|\/api\/webhooks\/(?:stripe|clerk|apple)\b/i },
  { label: "public-domain-in-copy", pattern: /\bpublic domain\b/i, onlyFiles: USER_FACING_COPY_FILES },
  {
    label: "license-name-in-marketing-readme",
    pattern: /\bApache[- ]2\.0\b|\bApache\s+License\b/i,
    matchPath: (rel) => rel === "README.md" || /^services\/.+\/README\.md$/i.test(rel),
  },
]);

export const SUITE_REPO_NAMES = Object.freeze([
  "hivra-memory",
  "hivra-drive",
  "hivra-fleet",
  "hivra-vault",
  "hivra-mesh",
  "hivra-beam",
  "hivra-verify",
]);

export const SUITE_SPECS = Object.freeze({
  "hivra-memory": {
    repoName: "hivra-memory",
    targetRepo: "hivra-cloud/hivra-memory",
    packageName: "@hivra/memory",
    version: "0.1.0",
    description: "Cross-agent persistent memory, local knowledge graph, MCP bridge, and self-hostable sync worker.",
    serviceDirs: [
      "services/hivra-agent-link",
      "services/memory-worker",
      "services/gbrain-self-host",
    ],
    cliEntryFiles: [
      "cli-ergonomics.mjs",
      "local-memory.mjs",
      "local-gbrain.mjs",
      "memory-bridge.mjs",
      "memory-backfill.mjs",
    ],
    exports: {
      "./local-memory": "./services/hivra-cli/src/local-memory.mjs",
      "./local-gbrain": "./services/hivra-cli/src/local-gbrain.mjs",
      "./memory-bridge": "./services/hivra-cli/src/memory-bridge.mjs",
      "./memory-backfill": "./services/hivra-cli/src/memory-backfill.mjs",
    },
    bin: {
      "hivra-mem": "./services/hivra-agent-link/bin/hivra-mem.mjs",
      "hivra-memory": "./services/hivra-agent-link/bin/hivra-mem.mjs",
      "hivra-agent-link": "./services/hivra-agent-link/bin/hivra-agent-link.mjs",
    },
    extraFiles: [
      {
        src: "docs/assets/suite/hivra-memory/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-memory/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-memory/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand:
      "node --test test/standalone-memory.test.mjs services/hivra-agent-link/test/capture-hook.test.mjs services/hivra-agent-link/test/link.test.mjs services/hivra-agent-link/test/local-cli-summarizer.test.mjs",
    extraCiSteps: [],
  },
  "hivra-drive": {
    repoName: "hivra-drive",
    targetRepo: "hivra-cloud/hivra-drive",
    packageName: "@hivra/drive",
    version: "0.1.0",
    description: "Mounted, versioned agent workspaces with offline-first sync, auto-merge, search, and stdio MCP.",
    isDriveAdapter: true,
    serviceDirs: ["services/hivra-drive"],
    cliEntryFiles: [],
    exports: {},
    bin: {},
    testCommand: "npm test",
    extraCiSteps: [],
  },
  "hivra-fleet": {
    repoName: "hivra-fleet",
    targetRepo: "hivra-cloud/hivra-fleet",
    packageName: "@hivra/fleet",
    version: "0.1.0",
    description: "Spare-laptop and server pooled Host Mode daemon, LAN discovery, tailnet detection, and outbound NAT-friendly connector.",
    serviceDirs: ["services/host-connector"],
    cliEntryFiles: [
      "cli-ergonomics.mjs",
      "host-daemon.mjs",
      "host-bootstrap.mjs",
      "lan-discovery.mjs",
      "tailnet.mjs",
    ],
    exports: {
      "./host-daemon": "./services/hivra-cli/src/host-daemon.mjs",
      "./host-bootstrap": "./services/hivra-cli/src/host-bootstrap.mjs",
      "./lan-discovery": "./services/hivra-cli/src/lan-discovery.mjs",
      "./tailnet": "./services/hivra-cli/src/tailnet.mjs",
    },
    bin: {
      "hivra-fleet": "./bin/hivra-fleet.mjs",
    },
    extraFiles: [
      {
        src: "scripts/release/suite-assets/hivra-fleet/bin/hivra-fleet.mjs",
        dest: "bin/hivra-fleet.mjs",
        mode: 0o755,
      },
      {
        src: "docs/assets/suite/hivra-fleet/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-fleet/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-fleet/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand: "node --test test/standalone-fleet.test.mjs",
    pythonTestArgs: ["-I", "-B", "-m", "unittest", "discover", "-s", "services/host-connector", "-p", "test_*.py"],
    extraCiSteps: [
      {
        name: "Run host-connector Python unit tests",
        run: 'python3 -I -B -m unittest discover -s services/host-connector -p "test_*.py"',
      },
    ],
  },
  "hivra-vault": {
    repoName: "hivra-vault",
    targetRepo: "hivra-cloud/hivra-vault",
    packageName: "@hivra/vault",
    version: "0.1.0",
    description: "Secret redaction, capability-scoped path broker, and egress allowlist proxy for AI agents.",
    serviceDirs: [],
    cliEntryFiles: [
      "cli-ergonomics.mjs",
      "capability-broker.mjs",
      "egress-proxy.mjs",
      "redactor.mjs",
    ],
    exports: {
      "./capability-broker": "./services/hivra-cli/src/capability-broker.mjs",
      "./egress-proxy": "./services/hivra-cli/src/egress-proxy.mjs",
      "./redactor": "./services/hivra-cli/src/redactor.mjs",
    },
    bin: {
      "hivra-vault": "./bin/hivra-vault.mjs",
    },
    extraFiles: [
      {
        src: "scripts/release/suite-assets/hivra-vault/bin/hivra-vault.mjs",
        dest: "bin/hivra-vault.mjs",
        mode: 0o755,
      },
      {
        src: "docs/assets/suite/hivra-vault/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-vault/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-vault/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand: "node --test test/standalone-vault.test.mjs",
    extraCiSteps: [],
  },
  "hivra-mesh": {
    repoName: "hivra-mesh",
    targetRepo: "hivra-cloud/hivra-mesh",
    packageName: "@hivra/mesh",
    version: "0.1.0",
    description: "Peer-to-peer local and cloud agent discovery, wake routing, session handoffs, and autostart daemon.",
    serviceDirs: [],
    cliEntryFiles: [
      "mesh-daemon.mjs",
      "mesh-client.mjs",
      "mesh-sessions.mjs",
      "mesh-wake.mjs",
      "mesh-autostart.mjs",
      "mesh-targeting.mjs",
      "mesh-mcp.mjs",
      "agent-installer.mjs",
    ],
    exports: {
      "./mesh-daemon": "./services/hivra-cli/src/mesh-daemon.mjs",
      "./mesh-client": "./services/hivra-cli/src/mesh-client.mjs",
      "./mesh-sessions": "./services/hivra-cli/src/mesh-sessions.mjs",
      "./mesh-wake": "./services/hivra-cli/src/mesh-wake.mjs",
      "./mesh-autostart": "./services/hivra-cli/src/mesh-autostart.mjs",
      "./mesh-targeting": "./services/hivra-cli/src/mesh-targeting.mjs",
      "./mesh-mcp": "./services/hivra-cli/src/mesh-mcp.mjs",
    },
    bin: {
      "hivra-mesh": "./bin/hivra-mesh.mjs",
    },
    extraFiles: [
      {
        src: "scripts/release/suite-assets/hivra-mesh/bin/hivra-mesh.mjs",
        dest: "bin/hivra-mesh.mjs",
        mode: 0o755,
      },
      {
        src: "docs/assets/suite/hivra-mesh/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-mesh/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-mesh/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand: "node --test test/standalone-mesh.test.mjs",
    extraCiSteps: [],
  },
  "hivra-beam": {
    repoName: "hivra-beam",
    targetRepo: "hivra-cloud/hivra-beam",
    packageName: "@hivra/beam",
    version: "0.1.0",
    description: "Local-to-cloud agent session move engine, portable bundles, project sync, and PTY session daemon.",
    serviceDirs: ["services/hivra-sessiond"],
    cliEntryFiles: [
      "cli-ergonomics.mjs",
      "move-engine.mjs",
      "portable-bundle.mjs",
      "project-sync.mjs",
      "session-bridge.mjs",
    ],
    exports: {
      "./move-engine": "./services/hivra-cli/src/move-engine.mjs",
      "./portable-bundle": "./services/hivra-cli/src/portable-bundle.mjs",
      "./project-sync": "./services/hivra-cli/src/project-sync.mjs",
      "./session-bridge": "./services/hivra-cli/src/session-bridge.mjs",
    },
    bin: {
      "hivra-beam": "./bin/hivra-beam.mjs",
    },
    extraFiles: [
      {
        src: "scripts/release/suite-assets/hivra-beam/bin/hivra-beam.mjs",
        dest: "bin/hivra-beam.mjs",
        mode: 0o755,
      },
      {
        src: "docs/assets/suite/hivra-beam/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-beam/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-beam/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand: "node --test test/standalone-beam.test.mjs",
    extraCiSteps: [
      {
        name: "Run hivra-sessiond Go unit tests",
        run: "cd services/hivra-sessiond && go test ./...",
        env: {
          GOTOOLCHAIN: "auto",
        },
      },
    ],
  },
  "hivra-verify": {
    repoName: "hivra-verify",
    targetRepo: "hivra-cloud/hivra-verify",
    packageName: "@hivra/verify",
    version: "0.1.0",
    description: "Immutable goal contracts, signed test and browser QA receipts, and accountability gates for autonomous agents.",
    serviceDirs: [],
    cliEntryFiles: [
      "cli-ergonomics.mjs",
      "verify-help.mjs",
      "goal-contract.mjs",
      "qa/index.mjs",
      "qa/browser-cdp.mjs",
      "qa/cookies.mjs",
      "qa/harness.mjs",
      "qa/plan.mjs",
      "qa/receipt.mjs",
      "qa/target-env.mjs",
      "accountability/index.mjs",
      "accountability/contract.mjs",
      "accountability/diff-audit.mjs",
      "accountability/evidence.mjs",
      "accountability/failure-ledger.mjs",
      "accountability/gate.mjs",
      "accountability/protected-suite.mjs",
      "accountability/reviewer.mjs",
      "accountability/storage.mjs",
      "accountability/supervisor.mjs",
    ],
    excludeImportPrefixes: ["services/hivra-cli/src/cua/"],
    exports: {
      "./goal-contract": "./services/hivra-cli/src/goal-contract.mjs",
      "./qa": "./services/hivra-cli/src/qa/index.mjs",
      "./accountability": "./services/hivra-cli/src/accountability/index.mjs",
    },
    bin: {
      "hivra-verify": "./bin/hivra-verify.mjs",
    },
    extraFiles: [
      {
        src: "scripts/release/suite-assets/hivra-verify/bin/hivra-verify.mjs",
        dest: "bin/hivra-verify.mjs",
        mode: 0o755,
      },
      {
        src: "docs/assets/suite/hivra-verify/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-verify/hero-dark.png",
        dest: "docs/assets/hero-dark.png",
        mode: 0o644,
      },
      {
        src: "docs/assets/suite/hivra-verify/hero-light.png",
        dest: "docs/assets/hero-light.png",
        mode: 0o644,
      },
    ],
    testCommand: "node --test test/standalone-verify.test.mjs",
    extraCiSteps: [],
  },
});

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
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "__pycache__") {
        continue;
      }
      collectRegularFiles(baseDir, abs, acc);
    } else if (lstat.isFile()) {
      if (entry.name === ".DS_Store" || entry.name.endsWith(".pyc")) continue;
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

function extractRelativeImports(sourceText) {
  const imports = new Set();
  const re = /(?:\bfrom\s+|(?:import|export)\s+|import\(\s*)["'](\.[^"'\r\n]+)["']/g;
  let match;
  while ((match = re.exec(sourceText)) !== null) {
    if (match[1]) imports.add(match[1]);
  }
  return [...imports];
}

function matchesPathPrefix(relPath, prefix) {
  const normalizedRel = String(relPath || "").replaceAll("\\", "/").replace(/\/+$/, "");
  const normalizedPrefix = String(prefix || "").replaceAll("\\", "/").replace(/\/+$/, "");
  if (!normalizedPrefix) return false;
  return normalizedRel === normalizedPrefix || normalizedRel.startsWith(`${normalizedPrefix}/`);
}

export function resolveCliImportClosure(sourceRoot, entryFiles, { excludePrefixes = [] } = {}) {
  const realServicesRoot = realpathSync(path.join(sourceRoot, "services"));
  const cliSrcRoot = path.join(sourceRoot, "services", "hivra-cli", "src");
  const normalizedExcludes = (excludePrefixes || [])
    .map((p) => String(p || "").replaceAll("\\", "/").replace(/\/+$/, ""))
    .filter(Boolean);
  const seen = new Set();
  const queue = entryFiles.map((rel) => path.resolve(cliSrcRoot, rel));

  while (queue.length > 0) {
    const abs = queue.shift();
    if (!abs || seen.has(abs)) continue;
    const lstat = lstatSync(abs);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new Error(`Refusing non-regular file in CLI import closure: ${abs}`);
    }
    const realAbs = realpathSync(abs);
    if (!isInside(realServicesRoot, realAbs)) {
      throw new Error(`CLI import closure escaped services/ boundary: ${abs}`);
    }
    const relFromRoot = path.relative(sourceRoot, abs).replaceAll("\\", "/");
    if (!relFromRoot.startsWith("services/")) {
      throw new Error(`CLI import closure escaped services/ boundary: ${relFromRoot}`);
    }
    if (normalizedExcludes.some((prefix) => matchesPathPrefix(relFromRoot, prefix))) {
      continue;
    }
    seen.add(abs);
    const text = readFileSync(abs, "utf8");
    for (const specifier of extractRelativeImports(text)) {
      const target = path.resolve(path.dirname(abs), specifier);
      if (pathExistsIncludingSymlink(target) && !seen.has(target)) {
        const targetRel = path.relative(sourceRoot, target).replaceAll("\\", "/");
        if (normalizedExcludes.some((prefix) => matchesPathPrefix(targetRel, prefix))) {
          continue;
        }
        queue.push(target);
      }
    }
  }

  return [...seen]
    .map((abs) => {
      const lstat = lstatSync(abs);
      return {
        rel: path.relative(sourceRoot, abs).replaceAll("\\", "/"),
        abs,
        mode: lstat.mode & 0o111 ? 0o755 : 0o644,
      };
    })
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

function sanitizeStagedBytes(relPath, bytes, repoName = "") {
  if (bytes.includes(0)) return bytes;
  const text = bytes.toString("utf8");
  let next = text;

  if (repoName === "hivra-mesh" && relPath.startsWith("services/") && relPath.endsWith(".mjs")) {
    next = next.replaceAll("hivra mesh ", "hivra-mesh ");
  }

  // Strip managed-canary domain references and unpublished npx hints from
  // staged open-source copies while keeping the monorepo runtime files untouched.
  if (relPath === "services/hivra-agent-link/README.md") {
    next = next
      .replace(/https:\/\/canary\.hermesos\.cloud/g, "https://hivra.cloud")
      .replace(/npx -y @hivra\/agent-link\b/g, "hivra-agent-link")
      .replace(/\u2014/g, " - ");
  } else if (relPath === "services/hivra-agent-link/test/link.test.mjs") {
    next = next.replace(/https:\/\/canary\.hermesos\.cloud/g, "https://hivra.cloud");
  } else if (relPath === "services/hivra-cli/src/redactor.mjs") {
    next = next.replace(
      /host !== "hivra\.cloud" && host !== "canary\.hermesos\.cloud"/g,
      'host !== "hivra.cloud" && host !== "canary.hivra.cloud"',
    );
  } else if (relPath === "services/host-connector/README.md") {
    next = next
      .replace(
        /\[relay\]\(\.\.\/host-relay-worker\/\)/g,
        "[relay](https://github.com/hivra-cloud/hivra/tree/main/services/host-relay-worker)",
      )
      .replace(
        /`dashboard\/bootstrap\/home-connector\/`/g,
        "[the Hivra control plane (`home-connector`)](https://github.com/hivra-cloud/hivra/tree/main/dashboard/bootstrap/home-connector)",
      )
      .replace(
        /`dashboard\/bootstrap\/local-bridge\/`/g,
        "[the Hivra control plane (`local-bridge`)](https://github.com/hivra-cloud/hivra/tree/main/dashboard/bootstrap/local-bridge)",
      );
  } else if (relPath === "services/hivra-sessiond/README.md") {
    next = next
      .replace(/\s*\u2014\s*/g, " - ")
      .replace(
        /\(\.\.\/\.\.\/docs\/superpowers\/specs\/2026-12-03-rex-class-sessions-and-agent-stack\.md\)/g,
        "(https://github.com/hivra-cloud/hivra/blob/main/docs/superpowers/specs/2026-12-03-rex-class-sessions-and-agent-stack.md)",
      );
  } else if (relPath === "services/hivra-cli/src/host-daemon.mjs") {
    next = next.replace(
      /\n  "https:\/\/canary\.hermesos\.cloud": \{\n    origin: "https:\/\/canary\.hermesos\.cloud",\n    claimUrl: "https:\/\/canary\.hermesos\.cloud\/api\/infrastructure\/lan-hosts\/claim",\n  \},/g,
      "",
    );
  }

  return next === text ? bytes : Buffer.from(next, "utf8");
}

function buildStandaloneCiWorkflow(spec) {
  const lines = [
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
    "      - name: Run standalone tests",
    "        run: npm test",
    "",
  ];

  for (const step of spec.extraCiSteps || []) {
    lines.push(`      - name: ${step.name}`);
    lines.push(`        run: ${step.run}`);
    if (step.env && Object.keys(step.env).length > 0) {
      lines.push("        env:");
      for (const [k, v] of Object.entries(step.env)) {
        lines.push(`          ${k}: ${v}`);
      }
    }
    lines.push("");
  }

  lines.push("      - name: Verify npm package tarball");
  lines.push("        run: npm pack --dry-run");
  lines.push("");
  return lines.join("\n");
}

function buildStandaloneSecurityMd(spec) {
  return [
    "# Security Policy",
    "",
    `Please report security vulnerabilities in ${spec.repoName} privately rather than opening a public issue.`,
    "Include reproduction steps, affected module or component, and impact.",
    "",
  ].join("\n");
}

function buildStandaloneGitignore() {
  return ["node_modules/", "*.tgz", ".DS_Store", "__pycache__/", "*.pyc", ""].join("\n");
}

function buildStandalonePackageJson(spec, extraClosureDirs = []) {
  const files = ["LICENSE", "README.md", "SECURITY.md"];
  if (
    spec.bin &&
    Object.values(spec.bin).some((target) => typeof target === "string" && target.startsWith("./bin/"))
  ) {
    files.push("bin/");
  }
  if (spec.cliEntryFiles && spec.cliEntryFiles.length > 0) {
    files.push("services/hivra-cli/src/");
  }
  for (const dir of spec.serviceDirs || []) {
    files.push(`${dir}/`);
  }
  for (const dir of extraClosureDirs) {
    if (!files.includes(dir)) {
      files.push(dir);
    }
  }
  files.push("!**/test/**", "!**/*.test.*", "!**/test_*.py", "!**/*_test.go");

  const pkg = {
    name: spec.packageName,
    version: spec.version,
    description: spec.description,
    license: "Apache-2.0",
    type: "module",
    files,
    engines: {
      node: ">=22.0.0",
    },
    repository: {
      type: "git",
      url: `https://github.com/${spec.targetRepo}.git`,
    },
    homepage: `https://github.com/${spec.targetRepo}#readme`,
    bugs: {
      url: `https://github.com/${spec.targetRepo}/issues`,
    },
    scripts: {
      test: spec.testCommand,
    },
  };
  if (spec.exports && Object.keys(spec.exports).length > 0) {
    pkg.exports = spec.exports;
  }
  if (spec.bin && Object.keys(spec.bin).length > 0) {
    pkg.bin = spec.bin;
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

function buildStandaloneReadme(spec) {
  const headerByRepo = {
    "hivra-memory": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Memory: shared persistent memory across every AI coding agent" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Memory",
      "",
      "Stop re-explaining your stack every time you open a fresh chat. Hivra Memory gives Claude Code, Codex, Cursor, OpenCode, and custom agents one shared memory store that runs offline on your machine or syncs across machines over an Ed25519-signed bridge.",
      "",
      "Save architecture rules once, pull compact wake-up briefs before turn 1, track episodic timelines, and pass workflow handoffs between agents with zero vendor lock-in.",
    ],
    "hivra-fleet": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Fleet: pool spare laptops and home servers for your AI agents" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Fleet",
      "",
      "You shouldn't pay cloud rent for a spare laptop or Linux server sitting two feet away. Hivra Fleet turns machines you already own into pooled agent hosts with UDP LAN discovery, Tailscale detection, safe Docker subnets, and an outbound Python connector that needs zero open inbound ports.",
    ],
    "hivra-vault": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Vault: stop AI agent credential leaks with secret redaction, path brokering, and SSRF guard" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Vault",
      "",
      "Live API keys don't belong sitting wide open inside an agent's `.env` file. Hivra Vault stops agent credential leaks at three layers: automatic secret redaction, a symlink-safe path broker that denies `.env` / `.ssh` / `.aws` reads, and an allowlist egress proxy that blocks cloud metadata SSRF targets.",
    ],
    "hivra-mesh": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Mesh: peer-to-peer local and cloud agent discovery and instant wake" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Mesh",
      "",
      "Stop gluing multi-agent workflows together with brittle polling loops. Hivra Mesh connects your local and cloud coding agents over a zero-dependency local Unix-socket hub with clean peer IDs, instant wake queues, stdio MCP tools, and native OS autostart.",
      "",
      "When one agent finishes a build or review, the next agent gets the handoff right away instead of sitting idle waiting on a timer.",
    ],
    "hivra-beam": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Beam: move live coding-agent sessions between laptop and cloud without leaking secrets" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Beam",
      "",
      "Start a task on your laptop, move the live workspace and coding session to a remote server when a heavy build hits, and close your lid without losing your place.",
      "",
      "Hivra Beam packs secret-scrubbed move bundles with SHA-256 verification, builds validated Mutagen sync plans, enforces explicit agent permission tiers, and ships a zero-dependency Go persistent PTY session runner (`hivra-sessiond`).",
    ],
    "hivra-verify": [
      '<p align="center">',
      "  <picture>",
      '    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.png" />',
      '    <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.png" />',
      '    <img src="docs/assets/hero-dark.png" alt="Hivra Verify: anti-cheat gates, goal contracts, and signed QA receipts for AI agents" width="860" />',
      "  </picture>",
      "</p>",
      "",
      "# Hivra Verify",
      "",
      'AI coding agents love saying "all fixed and tested" right before you open a broken build, or slipping `|| true` onto a failing test command.',
      "",
      "Hivra Verify enforces one simple rule: no proof, no done. Lock task contracts, block masked test exits (`|| true`, `--no-verify`) and diff cheats (`git diff | hivra-verify diff-audit --stdin`), and require SHA-256 or HMAC-signed QA receipts before work closes.",
    ],
  };

  const usageByRepo = {
    "hivra-memory": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Memory cross-agent Ed25519 sync and recall demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution showing the cross-agent Ed25519 sync workflow (<code>hivra-agent-link init</code>, <code>hivra-mem remember</code>, <code>recall</code>, <code>brief</code>, <code>status</code>) alongside zero-config local-first markdown memory below.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-memory.git",
      "cd hivra-memory",
      "",
      "# Option A: run the CLI binaries directly from the checkout (works offline with zero account)",
      "node services/hivra-agent-link/bin/hivra-mem.mjs --version",
      'node services/hivra-agent-link/bin/hivra-mem.mjs remember "Auth Architecture" "Use local operator auth for self-host installs." --tags auth,self-host --pinned',
      'node services/hivra-agent-link/bin/hivra-mem.mjs recall "operator auth"',
      "node services/hivra-agent-link/bin/hivra-mem.mjs brief",
      "",
      "# Option B: install `hivra-mem` and `hivra-agent-link` globally from source",
      "npm install -g .",
      "hivra-mem --version",
      "hivra-agent-link --version",
      "```",
      "",
      "### Programmatic Offline Markdown Memory (ESM)",
      "",
      "```bash",
      'node --input-type=module -e \'',
      '  import { rememberLocalMemory, recallLocalMemory, buildLocalMemoryBrief } from "./services/hivra-cli/src/local-memory.mjs";',
      '  const dir = "/tmp/hivra-memory-demo";',
      '  rememberLocalMemory({ localMemoryDir: dir, slug: "stack/auth", title: "Auth Architecture", content: "Use local operator auth for self-host installs.", trust: "decision", tags: ["auth", "self-host"] });',
      '  console.log("Recall:", recallLocalMemory({ localMemoryDir: dir, query: "operator auth" }).map((m) => m.slug));',
      '  console.log(buildLocalMemoryBrief({ localMemoryDir: dir }));',
      "'",
      "```",
      "",
      "### Connect Coding Agents (Hooks, Ed25519 Sync & Stdio MCP)",
      "",
      "`hivra-mem` and `hivra-agent-link mcp` default to local-first offline markdown memory (`~/.config/hivra/local-memory`) with zero account required. Install globally on `PATH`, optionally link an Ed25519 gateway for cross-machine sync, then install hooks or start the stdio MCP server:",
      "",
      "```bash",
      "# 1. Install `hivra-mem` and `hivra-agent-link` globally from this checkout",
      "npm install -g .",
      "",
      "# 2. Optional: pair an agent with Ed25519 challenge-response against a Hivra Memory gateway",
      'hivra-agent-link init --gateway https://hivra.cloud --org <org-id> --principal <principal-id> --nonce "<one-time-nonce>"',
      "",
      "#    Or self-join a Hivra Shared Memory & Agent Mesh gateway",
      'hivra-mem join --name "Code Reviewer" --runtime claude-code --alias reviewer',
      "",
      "# 3. Wire automatic Claude Code / Codex session-start and turn-capture hooks",
      "hivra-agent-link install-hooks --runtime auto",
      "",
      "# 4. Run the JSON-RPC 2.0 stdio MCP server (local offline by default, gateway-backed once linked)",
      "hivra-agent-link mcp",
      "```",
      "",
      "### Core `hivra-mem` CLI Commands",
      "",
      "All commands below work locally offline out of the box and switch automatically to your linked gateway once configured via `hivra-agent-link init` or `hivra-mem join`:",
      "",
      "```bash",
      "hivra-mem brief                                              # Compact wake-up memory brief",
      'hivra-mem remember "API Limits" "Keep rate limit at 15/min" --tags api,security',
      'hivra-mem recall "rate limit" --limit 5                      # Search memory',
      "hivra-mem read api-limits                                    # Read full memory page",
      "hivra-mem list --pinned                                      # List pinned pages",
      'hivra-mem episode "Deployed v1.4 cleanly" --tags deploy      # Append episodic event',
      "hivra-mem zoom                                               # Inspect episodic zoom tree",
      'hivra-mem handoff "Release PR" "Ready for QA" --status open  # Multi-agent workflow handoff',
      "hivra-mem status                                             # Check local offline & gateway link state",
      "hivra-mem --version                                          # Print CLI version",
      "```",
      "",
      "### Self-Host the Knowledge Graph or Edge Worker",
      "",
      "- **Docker Compose Knowledge Graph (`services/gbrain-self-host/`):** Run PostgreSQL + `gbrain` locally with `cd services/gbrain-self-host && docker compose up -d` (see [`services/gbrain-self-host/README.md`](services/gbrain-self-host/README.md)).",
      "- **Cloudflare Durable Object SQLite Worker (`services/memory-worker/`):** Per-user SQLite FTS5 + vector embeddings over HTTP MCP (`POST /mcp`) and `/v1/*` API (see [`services/memory-worker/README.md`](services/memory-worker/README.md)).",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Agent Link CLI & MCP** | `services/hivra-agent-link/` | Zero-dep `hivra-mem` and `hivra-agent-link` binaries, lifecycle capture hooks, and stdio MCP bridge |",
      "| **Local Memory Engine** | `services/hivra-cli/src/local-memory.mjs` | Local markdown knowledge graph, recall search, checkpoints, and wake-up briefs |",
      "| **Self-Hosted Graph Stack** | `services/gbrain-self-host/` | Docker Compose stack for self-hosted PostgreSQL + markdown graph memory |",
      "| **Edge Sync Worker** | `services/memory-worker/` | Cloudflare Durable Object SQLite + FTS5 + vector memory worker |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
    "hivra-fleet": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Fleet CLI hardware inspection, subnet, host service, and UDP discovery demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-fleet inspect</code>, <code>subnet</code>, live <code>hivra-fleet daemon</code>, UDP LAN <code>discover</code>, <code>pair-code</code>, and <code>python3 services/host-connector/hivra_connector.py --help</code>.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+ & Python 3.8+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-fleet.git",
      "cd hivra-fleet",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      "node bin/hivra-fleet.mjs inspect",
      "node bin/hivra-fleet.mjs pair-code",
      "node bin/hivra-fleet.mjs subnet",
      "",
      "# Option B: install the `hivra-fleet` command globally from source",
      "npm install -g .",
      "hivra-fleet inspect --json",
      "```",
      "",
      "### CLI Commands (`hivra-fleet`)",
      "",
      "```bash",
      "hivra-fleet inspect [--json]                          # CPU, RAM, GPU, Docker, LAN IPs, tailnet & tools (alias: status)",
      "hivra-fleet tailnet [--json]                          # Detect active Tailscale CGNAT IPv4 & DNS",
      "hivra-fleet discover [--timeout 1500] [--json]        # UDP multicast LAN discovery for nearby hosts",
      "hivra-fleet pair-code [--json]                        # Generate one-time 8-char host pairing code (alias: pairing-code)",
      "hivra-fleet subnet [--existing 10.0.0.0/24] [--json]  # Pick non-colliding Docker agent subnet (supports: subnet plan)",
      'hivra-fleet daemon --name "lab-box" --port 41235      # Start Host Mode HTTP + LAN beacon service (alias: `up`)',
      "hivra-fleet --version                                 # Print CLI version",
      "```",
      "",
      "### Outbound NAT-Friendly Python Connector (`services/host-connector/`)",
      "",
      "Connect a home server or laptop behind NAT without opening any inbound firewall ports (Python 3.8+ standard library only):",
      "",
      "```bash",
      "# Inspect connector options",
      "python3 services/host-connector/hivra_connector.py --help",
      "",
      "# Run the local folder bridge manually with a mode-0600 config",
      "python3 services/host-connector/hivra_bridge.py run --config ~/.config/hivra-bridge/config.json",
      "",
      "# Run the Python connector & bridge unit tests",
      'python3 -I -B -m unittest discover -s services/host-connector -p "test_*.py"',
      "```",
      "",
      "See [`services/host-connector/README.md`](services/host-connector/README.md) for systemd, launchd, and config details.",
      "",
      "### Programmatic Node ESM Exports",
      "",
      "```js",
      'import { collectLocalCapabilitiesAsync, generatePairingCode } from "./services/hivra-cli/src/lan-discovery.mjs";',
      'import { detectTailnetStatusAsync } from "./services/hivra-cli/src/tailnet.mjs";',
      'import { chooseRemoteNonCollidingSubnet } from "./services/hivra-cli/src/host-bootstrap.mjs";',
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Fleet CLI** | `bin/hivra-fleet.mjs` | Zero-dep CLI for host inspection, tailnet check, LAN discovery, pairing codes, subnets, and Host Mode startup |",
      "| **Host Mode Core** | `services/hivra-cli/src/` | `host-daemon.mjs`, `host-bootstrap.mjs`, `lan-discovery.mjs`, and `tailnet.mjs` |",
      "| **Python Host Connector** | `services/host-connector/` | Stdlib-only outbound WebSocket SSH/bridge connector (`hivra_connector.py`, `hivra_bridge.py`, systemd/launchd templates) |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "# Node CLI and module tests",
      "npm test",
      "",
      "# Python host-connector unit tests",
      'python3 -I -B -m unittest discover -s services/host-connector -p "test_*.py"',
      "```",
    ],
    "hivra-vault": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Vault CLI secret redaction, capability path broker, and SSRF egress guard demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-vault redact</code>, <code>check-path</code> (allowing safe source files while denying sensitive local files), and <code>check-egress</code> blocking SSRF metadata targets.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-vault.git",
      "cd hivra-vault",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      'node bin/hivra-vault.mjs redact --text "token=hvk_live_demo1234567890 url=https://user:pass@example.test/api"',
      "node bin/hivra-vault.mjs check-path .env --root .",
      "node bin/hivra-vault.mjs check-egress 169.254.169.254",
      "node bin/hivra-vault.mjs check-egress api.github.com",
      "",
      "# Option B: install the `hivra-vault` command globally from source",
      "npm install -g .",
      "hivra-vault --version",
      "```",
      "",
      "### CLI Commands (`hivra-vault`)",
      "",
      "```bash",
      'hivra-vault redact [--text <str> | --file <path>] [--secret <val>]... [--secret-env <VAR>]... [--from-env] [--json]',
      "hivra-vault check-path <path> [--root <dir>]... [--allow-env] [--capability <cap>] [--allow-capability <list>] [--strict] [--json]",
      "hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--strict] [--json]",
      "hivra-vault proxy [--host 127.0.0.1] [--port 8080] [--allow api.github.com,registry.npmjs.org] [--json]",
      "hivra-vault --version",
      "```",
      "",
      "### Programmatic Node ESM Example",
      "",
      "```bash",
      'node --input-type=module -e \'',
      '  import { SecretRedactor } from "./services/hivra-cli/src/redactor.mjs";',
      '  import { createCapabilityBroker } from "./services/hivra-cli/src/capability-broker.mjs";',
      '  import { isDomainAllowed, isReservedOrPrivateAddress } from "./services/hivra-cli/src/egress-proxy.mjs";',
      '  const redactor = new SecretRedactor(["my-api-key-999999"]);',
      '  console.log(redactor.redactText("key=my-api-key-999999 https://user:pass@example.test"));',
      '  const broker = createCapabilityBroker({ allowedRoots: [process.cwd()], requireAllowedRoots: true });',
      '  console.log("README.md:", broker.checkPath("README.md").allowed, ".env:", broker.checkPath(".env").allowed);',
      '  console.log("SSRF 127.0.0.1 blocked:", isReservedOrPrivateAddress("127.0.0.1"), "github allowed:", isDomainAllowed("api.github.com", ["*.github.com"]));',
      "'",
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Vault CLI** | `bin/hivra-vault.mjs` | Zero-dep CLI for secret redaction, path policy checks, egress checks, and running the allowlist proxy |",
      "| **Secret Redactor** | `services/hivra-cli/src/redactor.mjs` | Deterministic scrubbing for tokens, URL credentials, Authorization/Cookie headers, PEM keys, and env secrets |",
      "| **Capability Broker** | `services/hivra-cli/src/capability-broker.mjs` | Symlink-safe workspace root enforcement blocking `.env`, `.ssh`, `.aws`, `.gnupg`, `.kube`, and `.hivra` credentials |",
      "| **Egress Proxy** | `services/hivra-cli/src/egress-proxy.mjs` | Domain-allowlist HTTP/CONNECT proxy blocking private, loopback, link-local, metadata, and DNS-rebinding SSRF targets |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
    "hivra-mesh": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Mesh zero-ID agent discovery, handoff, and instant inbox demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-mesh start</code>, <code>link --dry-run</code>, <code>ls</code>, <code>send codex</code>, <code>inbox local:codex:acme-api --peek</code>, and clean <code>stop</code>.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-mesh.git",
      "cd hivra-mesh",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      "node bin/hivra-mesh.mjs status",
      "node bin/hivra-mesh.mjs peer-id --runtime codex",
      "node bin/hivra-mesh.mjs sessions --limit 5",
      "node bin/hivra-mesh.mjs autostart preview",
      "",
      "# Option B: install the `hivra-mesh` command globally from source",
      "npm install -g .",
      "hivra-mesh --version",
      "```",
      "",
      "### CLI Commands (`hivra-mesh`)",
      "",
      "```bash",
      "hivra-mesh ls [--all] [--verbose] [--json]                            # List active coding threads (hides temp/subagent noise by default)",
      'hivra-mesh ask latest "Summarize the last commit" [--no-wake]         # Ask any thread with zero-ID targeting and auto-wake',
      'hivra-mesh send claude "Ready for cold review" [--no-ping]            # Send a message with natural target resolution',
      'hivra-mesh reply <message-id> "Looks good" [--json]                   # Reply on a mesh thread by message_id',
      "hivra-mesh inbox [--ack] [--json]                                     # Read unread mesh messages",
      "hivra-mesh sessions [--runtime all|claude-code|codex|antigravity]     # Discover recent local coding-agent sessions",
      "hivra-mesh mcp                                                        # Run focused JSON-RPC 2.0 stdio MCP server",
      "hivra-mesh link [--dry-run] [--json]                                  # Auto-wire detected coding agents and start the local hub",
      "hivra-mesh doctor [--json]                                            # Verify local hub health, autostart env, TCC safety, and runtimes",
      "hivra-mesh status [--socket <path>] [--json]                          # Local hub health, socket path, and protocol invariants",
      "hivra-mesh peer-id [--runtime <name>] [--cwd <dir>] [--json]          # Deterministic local peer ID and git branch",
      "hivra-mesh autostart [status|preview|enable|disable] [--dry-run]      # Manage systemd / launchd / Windows startup unit",
      "hivra-mesh serve [--socket <path>] [--no-cloud] [--json]              # Start the local mesh HTTP hub (Ctrl+C to stop; alias: `daemon`)",
      "hivra-mesh stop [--socket <path>] [--json]                            # Gracefully stop the running local mesh hub",
      "hivra-mesh --version",
      "```",
      "",
      "### Programmatic Node ESM Example",
      "",
      "```bash",
      'node --input-type=module -e \'',
      '  import { deriveLocalPeerId } from "./services/hivra-cli/src/mesh-client.mjs";',
      '  import { MAX_HOP_DEPTH, DEFAULT_PRESENCE_TTL_MS } from "./services/hivra-cli/src/mesh-daemon.mjs";',
      '  import { resolveMeshAutostartConfig } from "./services/hivra-cli/src/mesh-autostart.mjs";',
      '  console.log("Peer ID:", deriveLocalPeerId({ runtime: "codex", cwd: process.cwd() }));',
      '  console.log("Invariants:", { MAX_HOP_DEPTH, DEFAULT_PRESENCE_TTL_MS });',
      '  console.log("Autostart unit:", resolveMeshAutostartConfig().kind);',
      "'",
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Mesh CLI** | `bin/hivra-mesh.mjs` | Zero-dep CLI for local hub lifecycle, peer IDs, local session discovery, peer inspection, and autostart |",
      "| **Mesh Hub Server** | `services/hivra-cli/src/mesh-daemon.mjs` | Local Unix-socket HTTP mesh server with hop-depth limits, TTLs, SSE events, and artifact relay |",
      "| **Mesh Client & Sessions** | `services/hivra-cli/src/mesh-client.mjs`, `mesh-sessions.mjs` | Peer discovery, presence reporting, context-aware messaging, and Claude/Codex/Antigravity session scanning |",
      "| **Wake & Autostart** | `services/hivra-cli/src/mesh-wake.mjs`, `mesh-autostart.mjs` | Bounded wake queueing and cross-platform systemd, launchd, and Windows startup unit generation |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
    "hivra-beam": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Beam CLI workspace inspect, secret-scrubbed bundle pack/unpack, Mutagen sync plan, and policy demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-beam inspect</code>, secret-scrubbed <code>pack</code> + SHA-256 <code>unpack</code>, <code>sync plan</code>, and <code>policy show</code>.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+ & Go 1.24+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-beam.git",
      "cd hivra-beam",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      'OUT_DIR="$(mktemp -d)"',
      "node bin/hivra-beam.mjs inspect",
      'node bin/hivra-beam.mjs pack --out "$OUT_DIR/workspace.bundle.b64"',
      'node bin/hivra-beam.mjs unpack "$OUT_DIR/workspace.bundle.b64"',
      "node bin/hivra-beam.mjs sync plan --slug my-app --alpha . --peer worker@host.example:/srv/my-app",
      "",
      "# Option B: install the `hivra-beam` command globally from source",
      "npm install -g .",
      "hivra-beam --version",
      "```",
      "",
      "### CLI Commands (`hivra-beam`)",
      "",
      "```bash",
      "hivra-beam inspect [--cwd <dir>] [--runtime auto|claude-code|codex] [--json]  # Git state, secret exclusions, policy & session runner status",
      "hivra-beam pack [--cwd <dir>] [--out <file>] [--move-id <id>] [--json]        # Build secret-scrubbed gzipped move bundle (mode 0600)",
      "hivra-beam unpack <bundle-file> [--json]                                      # Inspect move bundle contents safely without applying",
      "hivra-beam bundle export --workspace <dir> [--out <file.zip>] [--json]        # Export SHA-256-verified portable workspace ZIP bundle",
      "hivra-beam bundle import --bundle <file.zip> --target <dir> [--json]          # Verify checksums & safely unpack portable ZIP bundle",
      "hivra-beam sync plan --slug <slug> --alpha <dir> --peer <user@host:/path>     # Generate validated Mutagen remote sync command",
      "hivra-beam policy [show | set <observe|workspace-coop|fleet-operator>]        # Read or update local agent permission tier",
      "hivra-beam --version",
      "```",
      "",
      "### Build & Test the Go PTY Session Runner (`services/hivra-sessiond/`, Go 1.24+)",
      "",
      "Build the zero-dependency standard-library Go PTY session runner and companion CLI directly from source:",
      "",
      "```bash",
      "cd services/hivra-sessiond",
      "go test -v -race ./...",
      "go build -o bin/hivra-sessiond ./cmd/hivra-sessiond",
      "go build -o bin/hivra ./cmd/hivra",
      "./bin/hivra-sessiond --help",
      "```",
      "",
      "See [`services/hivra-sessiond/README.md`](services/hivra-sessiond/README.md) for persistent terminal attach, pane capture, and port-forward usage.",
      "",
      "### Programmatic Node ESM Example",
      "",
      "```bash",
      'node --input-type=module -e \'',
      '  import { buildMoveBundle, isSecretPath, unpackMoveBundle } from "./services/hivra-cli/src/move-engine.mjs";',
      '  console.log(".env blocked:", isSecretPath(".env"), "src/index.mjs allowed:", !isSecretPath("src/index.mjs"));',
      '  const packed = buildMoveBundle({ cwd: process.cwd(), runtime: "codex", moveId: "beam-demo-01" });',
      '  const info = unpackMoveBundle(packed.bundleBase64);',
      '  console.log("Packed & verified:", info.moveId, "sha256:", packed.manifest.content_sha256.slice(0, 16));',
      "'",
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Beam CLI** | `bin/hivra-beam.mjs` | Zero-dep CLI for workspace inspection, move bundle pack/unpack, portable ZIP bundles, Mutagen sync plans, and policy tiers |",
      "| **Move & Bundle Engine** | `services/hivra-cli/src/` | `move-engine.mjs`, `portable-bundle.mjs`, `project-sync.mjs`, and `session-bridge.mjs` |",
      "| **Go PTY Session Runner** | `services/hivra-sessiond/` | Stdlib-only Go 1.24+ persistent PTY multiplexer (`hivra-sessiond`) and CLI companion (`hivra`) |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "# Node CLI and module tests",
      "npm test",
      "",
      "# Go PTY session runner unit tests (requires Go 1.24+)",
      "cd services/hivra-sessiond && go test ./...",
      "```",
    ],
    "hivra-verify": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Verify CLI goal-contract check, command anti-cheat guard, diff audit, and signed receipt verification demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-verify goal-check</code>, <code>check-command</code> anti-cheat guard, <code>diff-audit</code>, and signed <code>receipt build</code> / <code>receipt verify</code>.</sub>",
      "</p>",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/hivra-cloud/hivra-verify.git",
      "cd hivra-verify",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      'OUT_DIR="$(mktemp -d)"',
      'node bin/hivra-verify.mjs goal-check --expected-count 5 --text "Completed 5 of 5 targets"',
      'node bin/hivra-verify.mjs check-command "npm test"',
      'node bin/hivra-verify.mjs qa-plan init --out "$OUT_DIR/qa-plan.json"',
      'node bin/hivra-verify.mjs receipt build --title "Release Smoke" --scenario cli-smoke:pass --out "$OUT_DIR/qa-receipt.json"',
      'node bin/hivra-verify.mjs receipt verify "$OUT_DIR/qa-receipt.json"',
      "",
      "# Option B: install the `hivra-verify` command globally from source",
      "npm install -g .",
      "hivra-verify --version",
      "```",
      "",
      "### CLI Commands (`hivra-verify`)",
      "",
      "```bash",
      'hivra-verify goal-check [--expect <expr>]... [--expected-count <n>] [--text <str>]... [--json]  # Evaluate goal contract & catch partial claims',
      'hivra-verify check-command "<cmd>" [--strict-verify] [--protected <glob,...>] [--json]          # Block --no-verify, || true, | cat, or protected edits',
      "hivra-verify qa-plan init [--env local|cloud_computer|ephemeral_vm] [--out <file.json>]         # Generate & hash deterministic QA plan",
      "hivra-verify qa-plan validate <plan.json> [--json]                                              # Validate QA plan schema and SHA-256",
      'hivra-verify receipt build --title <title> [--scenario <id:pass|fail>]... [--hmac-env <VAR>]    # Build signed QA verification receipt',
      "hivra-verify receipt verify <receipt.json> [--hmac-env <VAR>] [--json]                          # Verify receipt digest, coverage, and verdict",
      "hivra-verify diff-audit [--cwd <dir>] [--json]                                                  # Catch added suppressions, skipped tests, and stubs",
      'hivra-verify contract create --goal "<text>" [--risk tiny|normal|high] [--req "<text>"]...      # Lock an immutable HMAC-signed task contract',
      "hivra-verify contract status [--cwd <dir>] [--json]                                             # Inspect active task contract integrity",
      "hivra-verify --version",
      "```",
      "",
      "### Programmatic Node ESM Example",
      "",
      "```bash",
      'node --input-type=module -e \'',
      '  import { detectPartialClaimsInTexts } from "./services/hivra-cli/src/goal-contract.mjs";',
      '  import { buildQaReceipt, captureBuildStamp, verifyQaReceipt } from "./services/hivra-cli/src/qa/index.mjs";',
      '  import { inspectCommandForCheats } from "./services/hivra-cli/src/accountability/index.mjs";',
      '  console.log("Partial claim caught:", detectPartialClaimsInTexts(["Completed 2 of 5 targets"]).partials);',
      '  console.log("Cheat blocked:", inspectCommandForCheats({ command: "npm test || true" }).blocked);',
      '  const receipt = buildQaReceipt({ runId: "demo-1", plan: { title: "Demo" }, planSha256: "abc", build: captureBuildStamp(), scenarios: [{ id: "s1", status: "pass", required: true, requiredBoundary: "installed_binary", executedAgainst: "installed_binary" }], totalDurationMs: 1 });',
      '  console.log("Receipt valid:", verifyQaReceipt(receipt).valid);',
      "'",
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Verify CLI** | `bin/hivra-verify.mjs` | Zero-dep CLI for goal contracts, command anti-cheat checks, QA plans, signed receipts, diff audits, and task contracts |",
      "| **Goal Contracts** | `services/hivra-cli/src/goal-contract.mjs` | Machine-checkable numeric/state assertions, JSON path evaluation, and partial-claim detection |",
      "| **QA Harness & Receipts** | `services/hivra-cli/src/qa/` | Deterministic QA plans, boundary enforcement, and SHA-256 / HMAC-SHA256 tamper-evident verification receipts |",
      "| **Accountability Gates** | `services/hivra-cli/src/accountability/` | Immutable read-only contracts, diff audits, command cheat detection, protected suites, and failure ledgers |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
  };

  const suiteCrossLinks = [
    ["hivra", "Self-hostable control plane, local-first CLI, desktop app, and full suite monorepo"],
    ["hivra-drive", "Agent-native file drive, local sync, and MCP server"],
    ["hivra-memory", "Cross-agent persistent memory, local knowledge graph, and MCP bridge"],
    ["hivra-fleet", "Spare-laptop Host Mode service, LAN/tailnet discovery, and NAT-friendly host connector"],
    ["hivra-sandbox", "Multi-provider isolated agent sandboxes, attestation verification, and audit chains"],
    ["hivra-vault", "Deterministic secret redaction, capability file broker, and SSRF-safe egress proxy"],
    ["hivra-mesh", "Local multi-agent peer discovery, presence, wake queueing, and artifact relay"],
    ["hivra-beam", "Secret-safe workspace bundles, local-to-cloud session moves, and Go PTY session runner"],
    ["hivra-verify", "Machine-checkable goal contracts, diff audits, browser QA receipts, and failure ledgers"],
  ].map(([repo, summary]) => {
    const marker = repo === spec.repoName ? " **(this repo)**" : "";
    return `| [\`hivra-cloud/${repo}\`](https://github.com/hivra-cloud/${repo})${marker} | ${summary} |`;
  });

  const headerLines = headerByRepo[spec.repoName] || [`# ${spec.repoName}`, "", spec.description];

  return [
    ...headerLines,
    "",
    ...(usageByRepo[spec.repoName] || []),
    "",
    "## Self-Host Free vs. Hivra Cloud",
    "",
    "| Path | Best for | Setup |",
    "| --- | --- | --- |",
    "| **Self-host free (this repo)** | Full local ownership on your own machine, server, or keys with zero Hivra account required | Clone this repo and run locally in under 60 seconds |",
    "| **1-click managed ([Hivra Cloud](https://hivra.cloud))** | Skipping infra, key wiring, and server maintenance while running the full Hivra stack together | Sign in at [hivra.cloud](https://hivra.cloud) for managed cloud computers, sandboxes, and hosted tools |",
    "",
    "## Hivra Open-Source Suite",
    "",
    "Every Hivra module works standalone with zero account required, or together inside the full control plane ([`hivra-cloud/hivra`](https://github.com/hivra-cloud/hivra)):",
    "",
    "| Repo | What it does |",
    "| --- | --- |",
    ...suiteCrossLinks,
    "",
    "## License",
    "",
    "See [LICENSE](./LICENSE) for full license terms.",
    "",
  ].join("\n");
}

function buildStandaloneTestFile(repoName) {
  switch (repoName) {
    case "hivra-memory":
      return {
        rel: "test/standalone-memory.test.mjs",
        content: `import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseGbrainMarkdownPage,
  readLocalMemoryPage,
  rememberLocalMemory,
  sanitizeMemorySlug,
  serializeGbrainMarkdownPage,
} from "../services/hivra-cli/src/local-memory.mjs";
import { buildMemorySlug, slugifySegment } from "../services/hivra-cli/src/memory-backfill.mjs";
import { memoryEngineConfigPath } from "../services/hivra-cli/src/local-gbrain.mjs";

test("hivra-memory serializes, parses, stores, and reads local memory pages", () => {
  const slug = sanitizeMemorySlug("Architecture Notes / 2026!");
  assert.equal(slug, "architecture-notes/2026");

  const markdown = serializeGbrainMarkdownPage(
    {
      slug,
      title: "Architecture Notes",
      trust: "note",
      tags: ["memory", "standalone"],
    },
    "Deterministic local memory round-trip.",
  );
  const parsed = parseGbrainMarkdownPage(markdown, slug);
  assert.equal(parsed.meta.title, "Architecture Notes");
  assert.match(parsed.body, /Deterministic local memory round-trip/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-memory-standalone-"));
  try {
    const saved = rememberLocalMemory({
      localMemoryDir: tmpDir,
      slug,
      title: "Architecture Notes",
      content: "Stored via standalone hivra-memory.",
      kind: "note",
    });
    assert.ok(saved.slug);
    const loaded = readLocalMemoryPage({ localMemoryDir: tmpDir, slug: saved.slug });
    assert.ok(loaded);
    assert.match(loaded.body || loaded.content || "", /Stored via standalone hivra-memory/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hivra-memory backfill slug helpers and engine config path resolve cleanly", () => {
  assert.equal(slugifySegment("Agent Memory Sync"), "agent-memory-sync");
  assert.ok(buildMemorySlug(["codex", "Agent Memory Sync"]).includes("agent-memory-sync"));
  assert.equal(typeof memoryEngineConfigPath(), "string");
});
`,
      };

    case "hivra-fleet":
      return {
        rel: "test/standalone-fleet.test.mjs",
        content: `import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  formatDiscoverProbe,
  formatHostBeacon,
  generatePairingCode,
  maskPairingCode,
} from "../services/hivra-cli/src/lan-discovery.mjs";
import { isTailscaleCgnatIpv4, parseTailscaleStatusJson } from "../services/hivra-cli/src/tailnet.mjs";
import { chooseRemoteNonCollidingSubnet } from "../services/hivra-cli/src/host-bootstrap.mjs";
import { assertSafeHubUrl, parseTelemetryMarkersFromStdout } from "../services/hivra-cli/src/host-daemon.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const FLEET_BIN = path.join(REPO_ROOT, "bin", "hivra-fleet.mjs");

test("hivra-fleet pairing codes, LAN beacons, and tailnet parsers work standalone", () => {
  const code = generatePairingCode();
  assert.ok(typeof code === "string" && code.length >= 6);
  assert.notEqual(maskPairingCode(code), code);

  const probe = JSON.parse(formatDiscoverProbe("nonce-123"));
  assert.equal(probe.nonce, "nonce-123");

  const beacon = JSON.parse(
    formatHostBeacon({ hostId: "host-1", hostname: "lab-box", port: 8443, pairingCode: code }),
  );
  assert.equal(beacon.hostname, "lab-box");

  assert.equal(isTailscaleCgnatIpv4("100.64.1.2"), true);
  assert.equal(isTailscaleCgnatIpv4("192.168.1.2"), false);

  const ts = parseTailscaleStatusJson(JSON.stringify({ Self: { TailscaleIPs: ["100.64.0.10"], Online: true } }));
  assert.equal(ts.ipv4, "100.64.0.10");
});

test("hivra-fleet bootstrap subnet selection and hub URL safety enforce guardrails", () => {
  const subnet = chooseRemoteNonCollidingSubnet({ existingSubnets: ["10.0.0.0/24"] });
  assert.match(subnet, /^\\d+\\.\\d+\\.\\d+\\.\\d+\\/\\d+$/);
  assert.equal(assertSafeHubUrl("https://hivra.cloud"), "https://hivra.cloud");
  assert.throws(() => assertSafeHubUrl("javascript:alert(1)"));
  const markers = parseTelemetryMarkersFromStdout("hello\\n");
  assert.equal(markers, null);
});

test("hivra-fleet standalone CLI binary runs --help, inspect, tailnet, pair-code, subnet, symlinked invocation, and rejects invalid args", () => {
  const helpOut = execFileSync(process.execPath, [FLEET_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-fleet inspect/);
  assert.match(helpOut, /hivra-fleet daemon/);
  assert.ok(helpOut.includes("Self-host free with zero account, or skip setup on Hivra Cloud: https://hivra.cloud"));

  // Simulate npm install -g . symlinked binary invocation
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-fleet-symlink-"));
  try {
    const symlinkBin = path.join(linkDir, "hivra-fleet");
    fs.symlinkSync(FLEET_BIN, symlinkBin);
    const symOut = execFileSync(process.execPath, [symlinkBin, "pair-code", "--json"], { encoding: "utf8" });
    const symParsed = JSON.parse(symOut);
    assert.equal(symParsed.ok, true);
    assert.match(symParsed.data.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
  }

  const inspectRes = JSON.parse(execFileSync(process.execPath, [FLEET_BIN, "inspect", "--json"], { encoding: "utf8" }));
  assert.equal(inspectRes.ok, true);
  assert.equal(inspectRes.command, "inspect");
  assert.ok(inspectRes.data.capabilities.cpuCores >= 1);
  assert.ok(inspectRes.data.capabilities.memoryGb >= 1);

  const tailnetRes = JSON.parse(execFileSync(process.execPath, [FLEET_BIN, "tailnet", "--json"], { encoding: "utf8" }));
  assert.equal(tailnetRes.ok, true);
  assert.equal(typeof tailnetRes.data.active, "boolean");

  const pairRes = JSON.parse(execFileSync(process.execPath, [FLEET_BIN, "pair-code", "--json"], { encoding: "utf8" }));
  assert.equal(pairRes.ok, true);
  assert.match(pairRes.data.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  assert.notEqual(pairRes.data.masked, pairRes.data.pairingCode);

  const subnetRes = JSON.parse(
    execFileSync(process.execPath, [FLEET_BIN, "subnet", "--existing", "10.0.0.0/24", "--json"], { encoding: "utf8" }),
  );
  assert.equal(subnetRes.ok, true);
  assert.match(subnetRes.data.subnet, /^\\d+\\.\\d+\\.\\d+\\.\\d+\\/\\d+$/);

  // Version + ergonomic aliases (status, pairing-code, subnet plan)
  const verOut = execFileSync(process.execPath, [FLEET_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-fleet v\\d+\\.\\d+\\.\\d+/);
  const statusAlias = JSON.parse(execFileSync(process.execPath, [FLEET_BIN, "status", "--json"], { encoding: "utf8" }));
  assert.equal(statusAlias.ok, true);
  assert.equal(statusAlias.command, "inspect");
  const pairAlias = JSON.parse(execFileSync(process.execPath, [FLEET_BIN, "pairing-code", "--json"], { encoding: "utf8" }));
  assert.equal(pairAlias.ok, true);
  assert.match(pairAlias.data.pairingCode, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const subnetPlan = JSON.parse(
    execFileSync(process.execPath, [FLEET_BIN, "subnet", "plan", "--cidr", "10.0.0.0/24", "--json"], { encoding: "utf8" }),
  );
  assert.equal(subnetPlan.ok, true);
  assert.match(subnetPlan.data.subnet, /^\\d+\\.\\d+\\.\\d+\\.\\d+\\/\\d+$/);

  // Validation & error-path exit code 2 regressions
  for (const badArgs of [
    ["bogus-cmd"],
    ["inspect", "extra-arg"],
    ["discover", "--timeout="],
    ["discover", "--timeout", "99999"],
    ["daemon", "--port="],
    ["daemon", "--isolation=invalid"],
    ["daemon", "--egress=invalid"],
    ["daemon", "--hub=javascript:alert(1)"],
  ]) {
    const res = spawnSync(process.execPath, [FLEET_BIN, ...badArgs, "--json"], { encoding: "utf8" });
    assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
    const body = JSON.parse(res.stdout);
    assert.equal(body.ok, false);
  }
});

test("hivra-fleet daemon starts with real nodeId/daemonPort/pairingCode and exits 0 cleanly on SIGINT", async () => {
  const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-fleet-daemon-"));
  try {
    const child = spawn(
      process.execPath,
      [
        FLEET_BIN,
        "daemon",
        "--name",
        "smoke-host",
        "--bind",
        "127.0.0.1",
        "--port",
        "0",
        "--discovery-port",
        "0",
        "--no-lan",
        "--no-lid-closed",
        "--cli-dir",
        cliDir,
        "--json",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    let errBuf = "";
    child.stderr.on("data", (chunk) => {
      errBuf += chunk.toString("utf8");
    });

    const startupJson = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(\`Daemon startup timeout. stdout=\${buf} stderr=\${errBuf}\`));
      }, 10_000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        try {
          const parsed = JSON.parse(buf);
          clearTimeout(timer);
          resolve(parsed);
        } catch {}
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(\`Daemon exited prematurely (code=\${code}, signal=\${signal}): \${errBuf}\`));
      });
    });

    assert.equal(startupJson.ok, true);
    assert.equal(startupJson.status, "running");
    assert.equal(startupJson.data.name, "smoke-host");
    assert.ok(typeof startupJson.data.nodeId === "string" && startupJson.data.nodeId.length > 0);
    assert.ok(Number.isInteger(startupJson.data.daemonPort) && startupJson.data.daemonPort > 0);
    assert.notEqual(startupJson.data.pairingCodeMasked, "****-****");

    const exitResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(\`Daemon did not exit cleanly after SIGINT. stderr=\${errBuf}\`));
      }, 8_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      child.kill("SIGINT");
    });

    assert.equal(
      exitResult.code,
      0,
      \`Expected clean exit 0 on SIGINT, got code=\${exitResult.code} signal=\${exitResult.signal} stderr=\${errBuf}\`,
    );
  } finally {
    fs.rmSync(cliDir, { recursive: true, force: true });
  }
});
`,
      };

    case "hivra-vault":
      return {
        rel: "test/standalone-vault.test.mjs",
        content: `import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { REDACTED_MASK, SecretRedactor } from "../services/hivra-cli/src/redactor.mjs";
import {
  DEFAULT_DENIED_PATH_SEGMENTS,
  createCapabilityBroker,
} from "../services/hivra-cli/src/capability-broker.mjs";
import {
  isDomainAllowed,
  isReservedOrPrivateAddress,
} from "../services/hivra-cli/src/egress-proxy.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VAULT_BIN = path.join(REPO_ROOT, "bin", "hivra-vault.mjs");

test("hivra-vault SecretRedactor scrubs tokens and URL credentials while preserving benign public hub URL", () => {
  const syntheticToken = ["hvk", "live", "a1b2c3d4e5f6g7h8i9j0"].join("_");
  const redactor = new SecretRedactor(["super-secret-value-12345"]);

  const out = redactor.redactText(
    \`token=\${syntheticToken} url=https://user:pass@example.test/api raw=super-secret-value-12345\`,
  );
  assert.ok(!out.includes(syntheticToken));
  assert.ok(!out.includes("user:pass"));
  assert.ok(!out.includes("super-secret-value-12345"));
  assert.ok(out.includes(REDACTED_MASK));

  const envRedactor = SecretRedactor.fromEnv({ HIVRA_HUB_URL: "https://hivra.cloud" });
  assert.equal(envRedactor.redactText("https://hivra.cloud"), "https://hivra.cloud");
});

test("hivra-vault capability broker denies sensitive paths and egress proxy blocks private SSRF addresses", () => {
  assert.ok(DEFAULT_DENIED_PATH_SEGMENTS.includes("/.ssh"));
  assert.ok(DEFAULT_DENIED_PATH_SEGMENTS.includes("/.aws"));

  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-vault-ws-"));
  try {
    fs.writeFileSync(path.join(workspace, "notes.txt"), "hello workspace\\n");
    fs.writeFileSync(path.join(workspace, ".env"), "SECRET=1\\n");

    const broker = createCapabilityBroker({ allowedRoots: [workspace], requireAllowedRoots: true });
    assert.equal(broker.checkPath(path.join(workspace, "notes.txt")).allowed, true);
    assert.equal(broker.checkPath(path.join(workspace, ".env")).allowed, false);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }

  assert.equal(isDomainAllowed("api.github.com", ["*.github.com"]), true);
  assert.equal(isDomainAllowed("evil.example", ["*.github.com"]), false);
  assert.equal(isReservedOrPrivateAddress("127.0.0.1"), true);
  assert.equal(isReservedOrPrivateAddress("10.240.0.1"), true);
  assert.equal(isReservedOrPrivateAddress("169.254.169.254"), true);
  assert.equal(isReservedOrPrivateAddress("192.168.1.1"), true);
  assert.equal(isReservedOrPrivateAddress("93.184.216.34"), false);
});

test("hivra-vault standalone CLI runs --help, --version, redact, check-path, check-egress, symlinked bin, EPIPE, and invalid-arg exit 2", () => {
  const helpOut = execFileSync(process.execPath, [VAULT_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-vault redact/);
  assert.match(helpOut, /hivra-vault proxy/);

  const verOut = execFileSync(process.execPath, [VAULT_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-vault v\\d+\\.\\d+\\.\\d+/);

  // Symlinked global bin execution (simulates npm install -g .)
  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-vault-symlink-"));
  try {
    const symlinkBin = path.join(linkDir, "hivra-vault");
    fs.symlinkSync(VAULT_BIN, symlinkBin);
    const symOut = JSON.parse(
      execFileSync(process.execPath, [symlinkBin, "check-egress", "api.github.com", "--json"], { encoding: "utf8" }),
    );
    assert.equal(symOut.ok, true);
    assert.equal(symOut.data.allowed, true);
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
  }

  // Redact via stdin + --secret-env
  const synthetic = ["hvk", "live", "z9y8x7w6v5u4t3s2r1q0"].join("_");
  const redactRes = spawnSync(
    process.execPath,
    [VAULT_BIN, "redact", "--secret-env", "TEST_VAULT_SECRET", "--json"],
    {
      input: \`token=\${synthetic} custom=super-secret-inline-999\\n\`,
      encoding: "utf8",
      env: { ...process.env, TEST_VAULT_SECRET: "super-secret-inline-999" },
    },
  );
  assert.equal(redactRes.status, 0);
  const redactJson = JSON.parse(redactRes.stdout);
  assert.equal(redactJson.ok, true);
  assert.equal(redactJson.data.changed, true);
  assert.ok(!redactJson.data.redacted.includes(synthetic));
  assert.ok(!redactJson.data.redacted.includes("super-secret-inline-999"));

  // Check path policy: workspace file allowed, .env denied (exit 1 with --strict)
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-vault-cli-ws-"));
  try {
    fs.writeFileSync(path.join(ws, "app.txt"), "ok\\n");
    fs.writeFileSync(path.join(ws, ".env"), "KEY=1\\n");
    const allowRes = JSON.parse(
      execFileSync(process.execPath, [VAULT_BIN, "check-path", path.join(ws, "app.txt"), "--root", ws, "--json"], { encoding: "utf8" }),
    );
    assert.equal(allowRes.data.allowed, true);

    const denyRes = spawnSync(
      process.execPath,
      [VAULT_BIN, "check-path", path.join(ws, ".env"), "--root", ws, "--strict", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(denyRes.status, 1);
    assert.equal(JSON.parse(denyRes.stdout).data.allowed, false);
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  // Check egress: metadata IP blocked with --strict (exit 1)
  const ssrfRes = spawnSync(
    process.execPath,
    [VAULT_BIN, "check-egress", "http://169.254.169.254/latest/meta-data", "--strict", "--json"],
    { encoding: "utf8" },
  );
  assert.equal(ssrfRes.status, 1);
  const ssrfJson = JSON.parse(ssrfRes.stdout);
  assert.equal(ssrfJson.data.allowed, false);
  assert.equal(ssrfJson.data.reason, "private_or_reserved_blocked");

  // EPIPE safety when piped to a closed reader
  const epipeRes = spawnSync(
    "sh",
    ["-c", \`"\${process.execPath}" --no-warnings "\${VAULT_BIN}" --help | head -n 1\`],
    { encoding: "utf8" },
  );
  assert.equal(epipeRes.status, 0);
  assert.doesNotMatch(epipeRes.stderr, /EPIPE|Error:|Unhandled/i);

  // Non-canonical IPv4 SSRF forms blocked under --strict
  for (const sneakyIp of ["127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0"]) {
    const res = spawnSync(
      process.execPath,
      [VAULT_BIN, "check-egress", sneakyIp, "--allow", sneakyIp, "--strict", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(res.status, 1, \`Expected SSRF block (exit 1) for \${sneakyIp}\`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.data.allowed, false);
    assert.equal(parsed.data.reason, "private_or_reserved_blocked");
  }

  // Invalid flags / args exit 2 (including empty --allow fail-closed, non-http schemes, malformed brackets, short --secret)
  for (const badArgs of [
    ["bogus-cmd"],
    ["redact", "--text", "--json"],
    ["redact", "--text", "a", "--file", "b"],
    ["redact", "--text", "abc", "--secret", "short"],
    ["check-path"],
    ["check-egress"],
    ["check-egress", "api.github.com", "--allow", ","],
    ["check-egress", "file://api.github.com/etc/passwd"],
    ["check-egress", "javascript://api.github.com/x"],
    ["check-egress", "gopher://api.github.com/1"],
    ["check-egress", "ftp://api.github.com/x"],
    ["check-egress", "[api.github.com]evil.com"],
    ["proxy", "--allow", ","],
    ["proxy", "--port="],
    ["proxy", "--port", "99999"],
    ["--json=true"],
  ]) {
    const res = spawnSync(process.execPath, [VAULT_BIN, ...badArgs, "--json"], { encoding: "utf8" });
    assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }
});

test("hivra-vault proxy starts live, denies private SSRF HTTP request with 403, and exits 0 cleanly on SIGINT", async () => {
  const child = spawn(
    process.execPath,
    [VAULT_BIN, "proxy", "--host", "127.0.0.1", "--port", "0", "--allow", "api.github.com", "--json"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let errBuf = "";
  child.stderr.on("data", (chunk) => { errBuf += chunk.toString("utf8"); });

  const startup = await new Promise((resolve, reject) => {
    let buf = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(\`Proxy startup timeout. stdout=\${buf} stderr=\${errBuf}\`));
    }, 8_000);
    child.stdout.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      try {
        const parsed = JSON.parse(buf);
        clearTimeout(timer);
        resolve(parsed);
      } catch {}
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      reject(new Error(\`Proxy exited early (code=\${code}, signal=\${signal}): \${errBuf}\`));
    });
  });

  assert.equal(startup.ok, true);
  assert.equal(startup.status, "running");
  assert.ok(Number.isInteger(startup.data.port) && startup.data.port > 0);

  // Send real HTTP proxy request to blocked loopback IP -> expect 403
  const status = await new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port: startup.data.port, method: "GET", path: "http://127.0.0.1:80/" },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);

  const exitRes = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Proxy did not exit cleanly on SIGINT"));
    }, 6_000);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.kill("SIGINT");
  });
  assert.equal(exitRes.code, 0);
});
`,
      };

    case "hivra-mesh":
      return {
        rel: "test/standalone-mesh.test.mjs",
        content: `import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  DEFAULT_MESSAGE_TTL_MS,
  DEFAULT_PRESENCE_TTL_MS,
  MAX_HOP_DEPTH,
} from "../services/hivra-cli/src/mesh-daemon.mjs";
import {
  deriveLocalPeerId,
  extractMentionedWorkspaceFiles,
} from "../services/hivra-cli/src/mesh-client.mjs";
import { parseAgyConversationsOutput } from "../services/hivra-cli/src/mesh-sessions.mjs";
import { resolveMeshAutostartConfig } from "../services/hivra-cli/src/mesh-autostart.mjs";
import { DEFAULT_WAKE_SILENCE_MS, MAX_WAKE_QUEUE_PER_PEER } from "../services/hivra-cli/src/mesh-wake.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MESH_BIN = path.join(REPO_ROOT, "bin", "hivra-mesh.mjs");

test("hivra-mesh invariants, peer ID derivation, and session parsing work standalone", () => {
  assert.ok(Number.isInteger(MAX_HOP_DEPTH) && MAX_HOP_DEPTH >= 1);
  assert.ok(DEFAULT_PRESENCE_TTL_MS > 0);
  assert.ok(DEFAULT_MESSAGE_TTL_MS === null || (Number.isFinite(DEFAULT_MESSAGE_TTL_MS) && DEFAULT_MESSAGE_TTL_MS >= 0));
  assert.ok(DEFAULT_WAKE_SILENCE_MS > 0);
  assert.ok(MAX_WAKE_QUEUE_PER_PEER >= 1);

  const peerId = deriveLocalPeerId({ runtime: "codex", workspace: "/tmp/example-project" });
  assert.equal(typeof peerId, "string");
  assert.ok(peerId.length > 0);

  const mentioned = extractMentionedWorkspaceFiles("Check README.md and package.json please");
  assert.ok(Array.isArray(mentioned));

  const parsed = parseAgyConversationsOutput("");
  assert.ok(Array.isArray(parsed));

  const autostart = resolveMeshAutostartConfig();
  assert.ok(autostart && typeof autostart === "object");
  assert.match(autostart.content, /bin\\/hivra-mesh\\.mjs/);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "bin", "hivra-mesh.mjs")), true);
});

test("hivra-mesh standalone CLI runs --help, --version, status, peer-id, sessions, autostart preview, symlinked bin, EPIPE, and invalid-arg exit 2", () => {
  const helpOut = execFileSync(process.execPath, [MESH_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-mesh serve/);
  assert.match(helpOut, /hivra-mesh peer-id/);

  const verOut = execFileSync(process.execPath, [MESH_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-mesh v\\d+\\.\\d+\\.\\d+/);

  const linkDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-mesh-symlink-"));
  try {
    const symlinkBin = path.join(linkDir, "hivra-mesh");
    fs.symlinkSync(MESH_BIN, symlinkBin);
    const symPeer = JSON.parse(
      execFileSync(process.execPath, [symlinkBin, "peer-id", "--runtime", "codex", "--cwd", linkDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(symPeer.ok, true);
    assert.match(symPeer.data.peerId, /^local:codex:/);
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
  }

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "hm-cli-"));
  try {
    const statusJson = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "status", "--home", tmpHome, "--socket", path.join(tmpHome, "m.sock"), "--json"], { encoding: "utf8" }),
    );
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.data.running, false);
    assert.equal(statusJson.data.invariants.maxHopDepth, MAX_HOP_DEPTH);

    const sessionsJson = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "sessions", "--home", tmpHome, "--runtime", "codex", "--json"], { encoding: "utf8" }),
    );
    assert.equal(sessionsJson.ok, true);
    assert.equal(Array.isArray(sessionsJson.data.sessions), true);

    const previewJson = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "autostart", "preview", "--home", tmpHome, "--platform", "linux", "--json"], { encoding: "utf8" }),
    );
    assert.equal(previewJson.ok, true);
    assert.equal(previewJson.data.kind, "systemd-user");
    assert.match(previewJson.data.content, /ExecStart=/);

    // Refuses deleting arbitrary regular file passed to stop --socket
    const sentinelFile = path.join(tmpHome, "keep-me.txt");
    fs.writeFileSync(sentinelFile, "do-not-delete\\n");
    const badStop = spawnSync(process.execPath, [MESH_BIN, "stop", "--socket", sentinelFile, "--json"], { encoding: "utf8" });
    assert.equal(badStop.status, 2);
    assert.equal(JSON.parse(badStop.stdout).ok, false);
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "do-not-delete\\n");

    // Refuses symlinked autostart unit file target
    const unitDir = path.join(tmpHome, ".config", "systemd", "user");
    fs.mkdirSync(unitDir, { recursive: true });
    fs.symlinkSync(sentinelFile, path.join(unitDir, "hivra-mesh.service"));
    const badAutostart = spawnSync(
      process.execPath,
      [MESH_BIN, "autostart", "enable", "--home", tmpHome, "--platform", "linux", "--no-systemctl", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(badAutostart.status, 2);
    assert.equal(fs.readFileSync(sentinelFile, "utf8"), "do-not-delete\\n");

    // Refuses over-long Unix sun_path socket path (>108 bytes)
    const longSock = path.join(tmpHome, "a".repeat(140), "mesh.sock");
    const badServe = spawnSync(process.execPath, [MESH_BIN, "serve", "--socket", longSock, "--no-cloud", "--no-persist", "--json"], { encoding: "utf8" });
    assert.equal(badServe.status, 2);
    assert.equal(JSON.parse(badServe.stdout).ok, false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  const epipeRes = spawnSync(
    "sh",
    ["-c", \`"\${process.execPath}" --no-warnings "\${MESH_BIN}" --help | head -n 1\`],
    { encoding: "utf8" },
  );
  assert.equal(epipeRes.status, 0);
  assert.doesNotMatch(epipeRes.stderr, /EPIPE|Error:|Unhandled/i);

  for (const badArgs of [
    ["bogus-cmd"],
    ["sessions", "--runtime", "unknown-rt"],
    ["sessions", "--limit", "999"],
    ["peers", "--location", "mars"],
    ["autostart", "preview", "--platform", "amiga"],
    ["autostart", "bogus-sub"],
    ["status", "extra-arg"],
    ["--json=1"],
  ]) {
    const res = spawnSync(process.execPath, [MESH_BIN, ...badArgs, "--json"], { encoding: "utf8" });
    assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }
});

test("hivra-mesh serve starts live Unix-socket daemon, answers status/peers, and exits 0 cleanly on SIGINT", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hm-srv-"));
  const sockPath = path.join(tmpDir, "m.sock");
  try {
    const child = spawn(
      process.execPath,
      [MESH_BIN, "serve", "--socket", sockPath, "--cli-dir", tmpDir, "--home", tmpDir, "--no-cloud", "--no-persist", "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let errBuf = "";
    child.stderr.on("data", (chunk) => { errBuf += chunk.toString("utf8"); });

    const startup = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(\`Mesh serve startup timeout. stdout=\${buf} stderr=\${errBuf}\`));
      }, 10_000);
      child.stdout.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        try {
          const parsed = JSON.parse(buf);
          clearTimeout(timer);
          resolve(parsed);
        } catch {}
      });
      child.on("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(\`Mesh serve exited early (code=\${code}, signal=\${signal}): \${errBuf}\`));
      });
    });

    assert.equal(startup.ok, true);
    assert.equal(startup.status, "running");
    assert.equal(startup.data.socketPath, sockPath);

    const liveStatus = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "status", "--socket", sockPath, "--home", tmpDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(liveStatus.data.running, true);

    const livePeers = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "peers", "--socket", sockPath, "--json"], { encoding: "utf8" }),
    );
    assert.equal(livePeers.ok, true);
    assert.equal(Array.isArray(livePeers.data.peers), true);

    // Full send / inbox / reply / ask (--no-wake) / ls / doctor / link --dry-run / MCP parity
    const checkInA = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "checkin", "--socket", sockPath, "--home", tmpDir, "--runtime", "claude-code", "--cwd", tmpDir, "--summary", "Work on auth", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(checkInA.ok, true);

    const lsOut = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "ls", "--socket", sockPath, "--home", tmpDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(lsOut.ok, true);
    assert.equal(lsOut.data.peers.length, 1);

    const sent = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "send", "claude", "Check PR #1741", "--socket", sockPath, "--home", tmpDir, "--no-ping", "--no-git", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(sent.ok, true);
    assert.ok(sent.data.envelope.message_id);

    const inbox = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "inbox", checkInA.data.peer.peer_id, "--socket", sockPath, "--home", tmpDir, "--ack", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(inbox.ok, true);
    assert.equal(inbox.data.messages.length, 1);

    const replied = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "reply", sent.data.envelope.message_id, "Checked and green", "--socket", sockPath, "--home", tmpDir, "--no-ping", "--no-git", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(replied.ok, true);

    const askedQueued = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "ask", "latest", "Status?", "--socket", sockPath, "--home", tmpDir, "--no-wake", "--no-git", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(askedQueued.ok, true);

    const docOut = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "doctor", "--socket", sockPath, "--home", tmpDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(docOut.ok, true);
    assert.equal(Array.isArray(docOut.data.checks), true);

    const linkDry = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "link", "--socket", sockPath, "--home", tmpDir, "--dry-run", "--json"], { encoding: "utf8" }),
    );
    assert.equal(linkDry.ok, true);

    // Verify standalone stdio MCP server answers initialize + tools/list + mesh_list
    const mcpRes = spawnSync(
      process.execPath,
      [MESH_BIN, "mcp", "--socket", sockPath, "--home", tmpDir],
      {
        encoding: "utf8",
        input: [
          JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
          JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "mesh_list", arguments: {} } }),
        ].join("\\n") + "\\n",
      },
    );
    assert.equal(mcpRes.status, 0, mcpRes.stderr);
    const mcpLines = mcpRes.stdout.trim().split("\\n").map((l) => JSON.parse(l));
    assert.equal(mcpLines.length, 3);
    assert.ok(mcpLines[1].result.tools.some((t) => t.name === "mesh_list"));
    assert.ok(mcpLines[1].result.tools.some((t) => t.name === "mesh_ask"));
    const meshListPayload = JSON.parse(mcpLines[2].result.content[0].text);
    assert.equal(meshListPayload.ok, true);
    assert.equal(meshListPayload.peers.length, 1);

    const exitRes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Mesh daemon did not exit cleanly after hivra-mesh stop"));
      }, 8_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      const stopOut = JSON.parse(
        execFileSync(process.execPath, [MESH_BIN, "stop", "--socket", sockPath, "--json"], { encoding: "utf8" }),
      );
      assert.equal(stopOut.ok, true);
      assert.equal(stopOut.data.stopped, true);
    });
    assert.equal(exitRes.code, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("hivra-mesh standalone runtime contains zero monorepo 'hivra mesh ' hints", () => {
  const dirs = [path.join(REPO_ROOT, "bin"), path.join(REPO_ROOT, "services")];
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".mjs")) {
        const content = fs.readFileSync(full, "utf8");
        if (content.includes("hivra mesh ")) offenders.push(path.relative(REPO_ROOT, full));
      }
    }
  };
  dirs.forEach(walk);
  assert.deepEqual(offenders, []);
});
`,
      };

    case "hivra-beam":
      return {
        rel: "test/standalone-beam.test.mjs",
        content: `import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  buildMoveBundle,
  isSecretPath,
  unpackMoveBundle,
} from "../services/hivra-cli/src/move-engine.mjs";
import {
  buildMutagenSyncCreateArgs,
  mutagenSessionName,
  validatePeerTarget,
  validateProjectSlug,
} from "../services/hivra-cli/src/project-sync.mjs";
import {
  PERMISSION_TIERS,
  normalizePermissionTier,
} from "../services/hivra-cli/src/session-bridge.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BEAM_BIN = path.join(REPO_ROOT, "bin", "hivra-beam.mjs");

test("hivra-beam blocks secret paths and round-trips workspace move bundles", () => {
  assert.equal(isSecretPath(".env"), true);
  assert.equal(isSecretPath(".env.local"), true);
  assert.equal(isSecretPath("src/index.mjs"), false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-beam-standalone-"));
  try {
    fs.writeFileSync(path.join(tmp, "hello.txt"), "beam me up\\n");
    fs.writeFileSync(path.join(tmp, ".env"), "SECRET=never-ship\\n");

    const bundle = buildMoveBundle({
      cwd: tmp,
      runtime: "codex",
      moveId: "move-test-1",
    });
    assert.equal(bundle.moveId, "move-test-1");
    assert.ok(typeof bundle.bundleBase64 === "string" && bundle.bundleBase64.length > 0);
    const unpacked = unpackMoveBundle(bundle.bundleBase64);
    assert.equal(unpacked.moveId, "move-test-1");
    assert.equal(unpacked.runtime, "codex");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hivra-beam project-sync and session-bridge validators enforce safe slugs and tiers", () => {
  assert.equal(validateProjectSlug("my-app-01"), "my-app-01");
  assert.throws(() => validateProjectSlug("../escape"));
  assert.ok(mutagenSessionName("my-app-01").includes("my-app-01"));
  assert.equal(validatePeerTarget("worker@host.example:/srv/app"), "worker@host.example:/srv/app");
  assert.throws(() => validatePeerTarget("/bare/local/path"));
  const syncSpec = buildMutagenSyncCreateArgs({
    slug: "my-app-01",
    alphaPath: "/tmp/alpha",
    peerTarget: "worker@host.example:/srv/app",
  });
  assert.equal(syncSpec.sessionName, "hivra-my-app-01");
  assert.ok(Array.isArray(syncSpec.args) && syncSpec.args.includes("sync"));
  assert.ok(Array.isArray(PERMISSION_TIERS) || typeof PERMISSION_TIERS === "object");
  assert.equal(normalizePermissionTier("observe"), "observe");
  assert.throws(() => normalizePermissionTier("invalid-tier"));
});

test("hivra-beam standalone CLI runs --help, --version, inspect, pack/unpack, bundle export/import, sync plan, policy, symlinked bin, EPIPE, and invalid-arg exit 2", () => {
  const helpOut = execFileSync(process.execPath, [BEAM_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-beam pack/);
  assert.match(helpOut, /services\\/hivra-sessiond/);

  const verOut = execFileSync(process.execPath, [BEAM_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-beam v\\d+\\.\\d+\\.\\d+/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-beam-cli-"));
  try {
    const wsDir = path.join(tmp, "ws");
    const homeDir = path.join(tmp, "home");
    const importDir = path.join(tmp, "imported");
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });
    fs.writeFileSync(path.join(wsDir, "app.mjs"), "export const ok = true;\\n");
    fs.writeFileSync(path.join(wsDir, ".env"), "SECRET=excluded\\n");

    // Symlinked bin execution
    const symlinkBin = path.join(tmp, "hivra-beam");
    fs.symlinkSync(BEAM_BIN, symlinkBin);
    const inspectJson = JSON.parse(
      execFileSync(process.execPath, [symlinkBin, "inspect", "--cwd", wsDir, "--home", homeDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(inspectJson.ok, true);
    assert.ok(inspectJson.data.excludedSecretPaths.includes(".env"));

    // Pack + unpack move bundle
    const bundleFile = path.join(tmp, "move.b64");
    const packJson = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "pack", "--cwd", wsDir, "--move-id", "beam-cli-01", "--out", bundleFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(packJson.ok, true);
    assert.equal(packJson.data.moveId, "beam-cli-01");
    assert.ok(packJson.data.manifest.excluded_secret_paths.includes(".env"));

    const unpackJson = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "unpack", bundleFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(unpackJson.ok, true);
    assert.equal(unpackJson.data.moveId, "beam-cli-01");
    assert.equal(unpackJson.data.untrackedFilesCount, 1);

    // Portable ZIP bundle export excludes full secret parity set & enforces 0600 + symlink refusal
    fs.mkdirSync(path.join(wsDir, ".hivra"), { recursive: true });
    fs.mkdirSync(path.join(wsDir, ".kube"), { recursive: true });
    fs.writeFileSync(path.join(wsDir, ".hivra", "cli.json"), '{"token":"secret"}\\n');
    fs.writeFileSync(path.join(wsDir, ".kube", "config"), "secret-kube\\n");
    fs.writeFileSync(path.join(wsDir, "credentials.json"), '{"key":"secret"}\\n');
    fs.writeFileSync(path.join(wsDir, "id_rsa"), "secret-rsa\\n");
    fs.writeFileSync(path.join(wsDir, "service-account-prod.json"), '{"private_key":"secret"}\\n');

    const zipFile = path.join(tmp, "agent.zip");
    fs.writeFileSync(zipFile, "old\\n", { mode: 0o644 });
    fs.chmodSync(zipFile, 0o644);
    const exportJson = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "bundle", "export", "--workspace", wsDir, "--name", "demo-ws", "--out", zipFile, "--secret-key", "OPENAI_API_KEY", "--json"], { encoding: "utf8" }),
    );
    assert.equal(exportJson.ok, true);
    assert.equal(exportJson.data.fileCount, 1);
    assert.equal(fs.statSync(zipFile).mode & 0o777, 0o600);

    const zipSymlink = path.join(tmp, "agent-link.zip");
    fs.symlinkSync(zipFile, zipSymlink);
    const zipSymlinkRes = spawnSync(
      process.execPath,
      [BEAM_BIN, "bundle", "export", "--workspace", wsDir, "--out", zipSymlink, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(zipSymlinkRes.status, 2);
    assert.equal(JSON.parse(zipSymlinkRes.stdout).ok, false);

    const importJson = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "bundle", "import", "--bundle", zipFile, "--target", importDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(importJson.ok, true);
    assert.deepEqual(importJson.data.importedFiles, ["app.mjs"]);
    assert.equal(fs.existsSync(path.join(importDir, ".env")), false);
    assert.equal(fs.existsSync(path.join(importDir, ".hivra", "cli.json")), false);
    assert.equal(fs.existsSync(path.join(importDir, "credentials.json")), false);
    assert.equal(fs.existsSync(path.join(importDir, "id_rsa")), false);

    // Policy set refuses symlinked policy target
    const polSymHome = path.join(tmp, "pol-sym-home");
    const polTarget = path.join(tmp, "pol-target.txt");
    fs.writeFileSync(polTarget, "keep\\n");
    fs.mkdirSync(path.join(polSymHome, ".config", "hivra"), { recursive: true });
    fs.symlinkSync(polTarget, path.join(polSymHome, ".config", "hivra", "agent-policy.json"));
    const polSymRes = spawnSync(
      process.execPath,
      [BEAM_BIN, "policy", "set", "workspace-coop", "--home", polSymHome, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(polSymRes.status, 2);
    assert.equal(fs.readFileSync(polTarget, "utf8"), "keep\\n");

    // Sync plan + policy set/show
    const syncJson = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "sync", "plan", "--slug", "demo-app", "--alpha", wsDir, "--peer", "dev@host.example:/srv/demo", "--json"], { encoding: "utf8" }),
    );
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.data.sessionName, "hivra-demo-app");

    const setPol = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "policy", "set", "workspace-coop", "--home", homeDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(setPol.data.tier, "workspace-coop");
    const showPol = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "policy", "show", "--home", homeDir, "--json"], { encoding: "utf8" }),
    );
    assert.equal(showPol.data.tier, "workspace-coop");

    // Leading-dash --summary, 0600 overwrite enforcement, and symlink refusal on pack --out
    const overwritePath = path.join(tmp, "overwrite.bundle.b64");
    fs.writeFileSync(overwritePath, "stale\\n", { mode: 0o644 });
    fs.chmodSync(overwritePath, 0o644);
    const dashSummary = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "pack", "--cwd", tmp, "--out", overwritePath, "--summary", "- wip fix", "--json"], { encoding: "utf8" }),
    );
    assert.equal(dashSummary.ok, true);
    assert.equal(fs.statSync(overwritePath).mode & 0o777, 0o600);

    const symlinkOut = path.join(tmp, "symlink.bundle.b64");
    fs.symlinkSync(overwritePath, symlinkOut);
    const symlinkRes = spawnSync(process.execPath, [BEAM_BIN, "pack", "--cwd", tmp, "--out", symlinkOut, "--json"], { encoding: "utf8" });
    assert.equal(symlinkRes.status, 2);
    assert.equal(JSON.parse(symlinkRes.stdout).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const epipeRes = spawnSync(
    "sh",
    ["-c", \`"\${process.execPath}" --no-warnings "\${BEAM_BIN}" --help | head -n 1\`],
    { encoding: "utf8" },
  );
  assert.equal(epipeRes.status, 0);
  assert.doesNotMatch(epipeRes.stderr, /EPIPE|Error:|Unhandled/i);

  for (const badArgs of [
    ["bogus-cmd"],
    ["inspect", "--runtime", "invalid-rt"],
    ["pack", "--move-id", "../bad"],
    ["unpack"],
    ["bundle", "bogus"],
    ["sync", "plan", "--slug", "demo-app", "--alpha", "/tmp/a", "--peer", "/bare/local"],
    ["policy", "set", "root-admin"],
    ["--json=true"],
  ]) {
    const res = spawnSync(process.execPath, [BEAM_BIN, ...badArgs, "--json"], { encoding: "utf8" });
    assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }
});
`,
      };

    case "hivra-verify":
      return {
        rel: "test/standalone-verify.test.mjs",
        content: `import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
  compareValues,
  detectPartialClaimsInTexts,
  getJsonPath,
  normalizeGoalContract,
} from "../services/hivra-cli/src/goal-contract.mjs";
import { buildQaReceipt, verifyQaReceipt } from "../services/hivra-cli/src/qa/receipt.mjs";
import { hasGitNoVerifyFlag, inspectCommandForCheats } from "../services/hivra-cli/src/accountability/diff-audit.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERIFY_BIN = path.join(REPO_ROOT, "bin", "hivra-verify.mjs");

test("hivra-verify goal contracts, JSON path evaluation, and partial-claim detection work standalone", () => {
  const contract = normalizeGoalContract({ expectedCount: 3, expectedState: "done" });
  assert.equal(contract.expectedCount, 3);
  assert.equal(contract.expectedState, "done");

  assert.equal(getJsonPath({ status: { ok: true } }, "status.ok"), true);
  assert.equal(compareValues(3, ">=", 3), true);
  assert.equal(compareValues(2, ">=", 3), false);

  const partial = detectPartialClaimsInTexts(["Completed 2 of 5 targets, leaving the rest for later."]);
  assert.equal(partial.partials.length, 1);
  assert.equal(partial.partials[0].achieved, 2);
  assert.equal(partial.partials[0].expected, 5);
});

test("hivra-verify signs and verifies QA receipts and detects accountability cheat commands", () => {
  const receipt = buildQaReceipt({
    runId: "test-run-1",
    plan: { title: "Smoke Plan" },
    planSha256: "abc123",
    build: { headSha: "non-git", treeHash: "non-git", dirty: false, dirtyHash: null },
    scenarios: [
      {
        id: "smoke",
        status: "pass",
        required: true,
        requiredBoundary: "installed_binary",
        executedAgainst: "installed_binary",
      },
    ],
    totalDurationMs: 1,
  });
  assert.ok(receipt);
  const verified = verifyQaReceipt(receipt);
  assert.equal(verified.valid, true);

  assert.equal(hasGitNoVerifyFlag("git commit --no-verify -m test"), true);
  assert.equal(hasGitNoVerifyFlag("git commit -m test"), false);
  const cheatCheck = inspectCommandForCheats({ command: "npm test || true" });
  assert.equal(cheatCheck.blocked, true);
});

test("hivra-verify standalone CLI runs --help, --version, goal-check, check-command, qa-plan, signed/tampered receipts, contract, symlinked bin, EPIPE, and exit 2 errors", () => {
  const helpOut = execFileSync(process.execPath, [VERIFY_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-verify goal-check/);
  assert.match(helpOut, /hivra-verify receipt build/);

  const verOut = execFileSync(process.execPath, [VERIFY_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-verify v\\d+\\.\\d+\\.\\d+/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-verify-cli-"));
  try {
    // Symlinked global bin execution
    const symlinkBin = path.join(tmp, "hivra-verify");
    fs.symlinkSync(VERIFY_BIN, symlinkBin);

    // Goal-check: passing 5/5 -> exit 0; partial 2/5 -> exit 1
    const passGoal = JSON.parse(
      execFileSync(process.execPath, [symlinkBin, "goal-check", "--expected-count", "5", "--text", "Completed 5 of 5 targets", "--json"], { encoding: "utf8" }),
    );
    assert.equal(passGoal.ok, true);

    const failGoal = spawnSync(
      process.execPath,
      [VERIFY_BIN, "goal-check", "--expected-count", "5", "--text", "Completed 2 of 5 targets", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(failGoal.status, 1);
    assert.equal(JSON.parse(failGoal.stdout).ok, false);

    // Check-command: clean -> exit 0; cheat -> exit 1
    const cleanCmd = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "check-command", "npm test", "--json"], { encoding: "utf8" }),
    );
    assert.equal(cleanCmd.ok, true);
    assert.equal(cleanCmd.data.blocked, false);

    const cheatCmd = spawnSync(
      process.execPath,
      [VERIFY_BIN, "check-command", "git commit --no-verify -m bypass", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cheatCmd.status, 1);
    assert.equal(JSON.parse(cheatCmd.stdout).data.blocked, true);

    // QA plan init + validate
    const planFile = path.join(tmp, "plan.json");
    const initPlan = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "qa-plan", "init", "--cwd", tmp, "--out", planFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(initPlan.ok, true);
    const valPlan = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "qa-plan", "validate", planFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(valPlan.ok, true);
    assert.equal(valPlan.data.planSha256, initPlan.data.planSha256);

    // HMAC-signed receipt build -> verify pass -> tamper -> verify fail (exit 1)
    const receiptFile = path.join(tmp, "receipt.json");
    const hmacEnv = { ...process.env, VERIFY_TEST_HMAC: "test-hmac-signing-key-2026" };
    const builtRec = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "receipt", "build", "--title", "Release Gate", "--scenario", "cli-smoke:pass", "--hmac-env", "VERIFY_TEST_HMAC", "--out", receiptFile, "--json"],
        { encoding: "utf8", env: hmacEnv },
      ),
    );
    assert.equal(builtRec.ok, true);
    assert.equal(builtRec.data.alg, "hmac-sha256");

    const verifyOk = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "receipt", "verify", receiptFile, "--hmac-env", "VERIFY_TEST_HMAC", "--json"],
        { encoding: "utf8", env: hmacEnv },
      ),
    );
    assert.equal(verifyOk.ok, true);

    // Tamper receipt payload -> must fail verification with exit 1
    const rawRec = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
    rawRec.payload.planTitle = "Tampered Plan";
    fs.writeFileSync(receiptFile, JSON.stringify(rawRec, null, 2));
    const verifyTampered = spawnSync(
      process.execPath,
      [VERIFY_BIN, "receipt", "verify", receiptFile, "--hmac-env", "VERIFY_TEST_HMAC", "--json"],
      { encoding: "utf8", env: hmacEnv },
    );
    assert.equal(verifyTampered.status, 1);
    assert.equal(JSON.parse(verifyTampered.stdout).ok, false);

    // Contract create + status
    const acctDir = path.join(tmp, "acct");
    const created = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "contract", "create", "--cwd", tmp, "--goal", "Ship standalone verify CLI", "--risk", "normal", "--accountability-dir", acctDir, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(created.ok, true);
    const status = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "contract", "status", "--cwd", tmp, "--accountability-dir", acctDir, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(status.ok, true);
    assert.equal(status.data.id, created.data.id);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const epipeRes = spawnSync(
    "sh",
    ["-c", \`"\${process.execPath}" --no-warnings "\${VERIFY_BIN}" --help | head -n 1\`],
    { encoding: "utf8" },
  );
  assert.equal(epipeRes.status, 0);
  assert.doesNotMatch(epipeRes.stderr, /EPIPE|Error:|Unhandled/i);

  for (const badArgs of [
    ["bogus-cmd"],
    ["goal-check"],
    ["goal-check", "--expected-count", "abc"],
    ["check-command"],
    ["qa-plan", "bogus"],
    ["qa-plan", "init", "--url", "javascript:alert(1)"],
    ["qa-plan", "init", "--url", "file:///etc/passwd"],
    ["receipt", "build"],
    ["receipt", "build", "--title", "x", "--scenario", "bad-format"],
    ["contract", "create", "--goal", "x", "--risk", "extreme"],
    ["--json=true"],
  ]) {
    const res = spawnSync(process.execPath, [VERIFY_BIN, ...badArgs, "--json"], { encoding: "utf8" });
    assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
    assert.equal(JSON.parse(res.stdout).ok, false);
  }

  // diff-audit invocation + qa-plan init --out 0600 overwrite & symlink refusal
  const auditTmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-verify-audit-"));
  try {
    const diffOut = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "diff-audit", "--cwd", auditTmp, "--json"], { encoding: "utf8" }),
    );
    assert.equal(diffOut.ok, true);
    assert.equal(diffOut.command, "diff-audit");

    const planOut = path.join(auditTmp, "plan.json");
    fs.writeFileSync(planOut, "{}\\n", { mode: 0o644 });
    fs.chmodSync(planOut, 0o644);
    const initRes = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "qa-plan", "init", "--cwd", auditTmp, "--url", "https://example.test", "--out", planOut, "--json"], { encoding: "utf8" }),
    );
    assert.equal(initRes.ok, true);
    assert.equal(fs.statSync(planOut).mode & 0o777, 0o600);

    const planLink = path.join(auditTmp, "plan-link.json");
    fs.symlinkSync(planOut, planLink);
    const symPlanRes = spawnSync(process.execPath, [VERIFY_BIN, "qa-plan", "init", "--cwd", auditTmp, "--out", planLink, "--json"], { encoding: "utf8" });
    assert.equal(symPlanRes.status, 2);
    assert.equal(JSON.parse(symPlanRes.stdout).ok, false);
    // receipt build --out 0600 overwrite & symlink refusal + diff-audit nonexistent --cwd exit 2
    const recOverwrite = path.join(auditTmp, "receipt-overwrite.json");
    fs.writeFileSync(recOverwrite, "{}\\n", { mode: 0o644 });
    fs.chmodSync(recOverwrite, 0o644);
    const recBuilt = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "receipt", "build", "--title", "Overwrite Check", "--scenario", "s1:pass", "--out", recOverwrite, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(recBuilt.ok, true);
    assert.equal(fs.statSync(recOverwrite).mode & 0o777, 0o600);

    const recLink = path.join(auditTmp, "receipt-link.json");
    fs.symlinkSync(recOverwrite, recLink);
    const recSymRes = spawnSync(
      process.execPath,
      [VERIFY_BIN, "receipt", "build", "--title", "Symlink Check", "--out", recLink, "--json"],
      { encoding: "utf8" },
    );
    assert.equal(recSymRes.status, 2);
    assert.equal(JSON.parse(recSymRes.stdout).ok, false);

    const missingCwdRes = spawnSync(
      process.execPath,
      [VERIFY_BIN, "diff-audit", "--cwd", path.join(auditTmp, "does-not-exist"), "--json"],
      { encoding: "utf8" },
    );
    assert.equal(missingCwdRes.status, 2);
    assert.equal(JSON.parse(missingCwdRes.stdout).ok, false);
  } finally {
    fs.rmSync(auditTmp, { recursive: true, force: true });
  }
});

test("hivra-verify does not bundle unrelated services/hivra-cli/src/cua and still imports ./qa cleanly", async () => {
  assert.equal(fs.existsSync(path.join(REPO_ROOT, "services", "hivra-cli", "src", "cua")), false);
  const qaMod = await import("../services/hivra-cli/src/qa/index.mjs");
  assert.equal(typeof qaMod.runQaPlan, "function");
  const res = await qaMod.runQaPlan({
    planInput: {
      title: "Standalone CUA Fallback Check",
      environment: { env: "local", os: "any" },
      hygiene: { checkOrphanProcesses: false },
      scenarios: [
        {
          id: "cua-fallback",
          driver: "desktop_cua",
          required: true,
          steps: [{ action: "see" }],
        },
      ],
    },
    repoDir: REPO_ROOT,
  });
  assert.equal(res.blockedEnv, true);
  assert.equal(res.receipt?.payload?.scenarios?.[0]?.status, "blocked_env");
  assert.match(res.receipt?.payload?.scenarios?.[0]?.detail || "", /Desktop CUA driver requires the full Hivra CLI CUA runtime/);
});
`,
      };

    default:
      throw new Error(`No standalone test template defined for ${repoName}`);
  }
}

const PNG_IEND_CHUNK = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const MEDIA_FORBIDDEN_LITERALS = [
  { label: "private-repo-in-media", pattern: /ashneil12\/hivra-cloud/i },
  { label: "hermesos-domain-in-media", pattern: /hermesos\.cloud/i },
  { label: "private-key-in-media", pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i },
];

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

export function scanForbiddenStandaloneContent(stageDir, relPaths) {
  const violations = [];
  for (const rel of relPaths) {
    const abs = path.join(stageDir, rel);
    const bytes = readFileSync(abs);
    if (isDocsAssetMediaPath(rel)) {
      if (!isVerifiedMediaAsset(rel, bytes)) {
        violations.push({ path: rel, rule: "invalid-media-asset" });
        if (!bytes.includes(0)) {
          const text = bytes.toString("utf8");
          for (const rule of FORBIDDEN_STANDALONE_STRINGS) {
            if (rule.matchPath && !rule.matchPath(rel)) continue;
            if (rule.onlyFiles && !rule.onlyFiles.has(rel)) continue;
            if (rule.exemptFiles && rule.exemptFiles.has(rel)) continue;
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
      if (rule.matchPath && !rule.matchPath(rel)) continue;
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

function stageDriveAdapterRepo({
  sourceRoot,
  driveSourceDir,
  stageDir,
  licenseBytes,
  verify,
  runGitleaks,
  requireGitleaks,
}) {
  const spec = SUITE_SPECS["hivra-drive"];
  const sourceFiles = collectRegularFiles(driveSourceDir);
  mkdirSync(stageDir, { recursive: true });

  let succeeded = false;
  try {
    const stagedEntries = [];
    const writeStaged = (rel, bytes, mode = 0o644) => {
      const target = path.join(stageDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      chmodSync(target, mode);
      stagedEntries.push({ path: rel, bytes: bytes.length, sha256: sha256(bytes), mode: mode.toString(8) });
    };

    for (const file of sourceFiles) {
      if (file.rel === ".github/workflows/ci.yml") continue;
      let bytes = readFileSync(file.abs);
      if (file.rel === "package.json") {
        const pkg = JSON.parse(bytes.toString("utf8"));
        pkg.repository = { type: "git", url: `https://github.com/${spec.targetRepo}.git` };
        pkg.homepage = `https://github.com/${spec.targetRepo}#readme`;
        pkg.bugs = { url: `https://github.com/${spec.targetRepo}/issues` };
        delete pkg.private;
        bytes = Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, "utf8");
      } else if (file.rel === "LICENSE") {
        bytes = licenseBytes;
      } else if (file.rel === "README.md") {
        let text = bytes.toString("utf8");
        text = text.replace(/\u2014/g, " - ").replace(/\bApache[- ]2\.0\b|\bApache\s+License\b/gi, "open-source");
        bytes = Buffer.from(text, "utf8");
      }
      writeStaged(file.rel, bytes, file.mode);
    }

    if (!stagedEntries.some((e) => e.path === "LICENSE")) {
      writeStaged("LICENSE", licenseBytes, 0o644);
    }
    if (!stagedEntries.some((e) => e.path === "SECURITY.md")) {
      writeStaged("SECURITY.md", Buffer.from(buildStandaloneSecurityMd(spec), "utf8"), 0o644);
    }
    if (!stagedEntries.some((e) => e.path === ".gitignore")) {
      writeStaged(".gitignore", Buffer.from(buildStandaloneGitignore(), "utf8"), 0o644);
    }
    writeStaged(".github/workflows/ci.yml", Buffer.from(buildStandaloneCiWorkflow(spec), "utf8"), 0o644);

    const result = finalizeAndVerifyStage({
      sourceRoot,
      spec,
      stageDir,
      stagedEntries,
      verify,
      runGitleaks,
      requireGitleaks,
    });
    succeeded = true;
    return result;
  } finally {
    if (!succeeded) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

function finalizeAndVerifyStage({
  sourceRoot,
  spec,
  stageDir,
  stagedEntries,
  verify,
  runGitleaks,
  requireGitleaks,
}) {
  stagedEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifestHash = sha256(Buffer.from(JSON.stringify(stagedEntries), "utf8"));

  if (!spec.isDriveAdapter) {
    const readmeText = readFileSync(path.join(stageDir, "README.md"), "utf8");
    const requiredAssets = [
      { rel: "docs/assets/demo.gif", maxBytes: MAX_DEMO_GIF_BYTES, label: "GIF" },
      { rel: "docs/assets/hero-dark.png", maxBytes: MAX_HERO_PNG_BYTES, label: "PNG" },
      { rel: "docs/assets/hero-light.png", maxBytes: MAX_HERO_PNG_BYTES, label: "PNG" },
    ];
    for (const asset of requiredAssets) {
      if (!stagedEntries.some((e) => e.path === asset.rel)) {
        throw new Error(`[${spec.repoName}] Standalone staging requires ${asset.rel}.`);
      }
      const assetBytes = readFileSync(path.join(stageDir, asset.rel));
      if (assetBytes.length > asset.maxBytes) {
        throw new Error(
          `[${spec.repoName}] Staged ${asset.rel} exceeds ${Math.round(asset.maxBytes / (1024 * 1024))} MB limit (${assetBytes.length} bytes).`,
        );
      }
      if (!isVerifiedMediaAsset(asset.rel, assetBytes)) {
        throw new Error(`[${spec.repoName}] Staged ${asset.rel} failed ${asset.label} asset validation.`);
      }
      if (!readmeText.includes(asset.rel)) {
        throw new Error(`[${spec.repoName}] Standalone README.md must reference ${asset.rel}.`);
      }
    }
  }

  // Initialize local-only git index (zero remotes, zero push) so inspectPublicTree verifies exact tracked files
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Hivra Release Staging",
    GIT_AUTHOR_EMAIL: "noreply@hivra.cloud",
    GIT_COMMITTER_NAME: "Hivra Release Staging",
    GIT_COMMITTER_EMAIL: "noreply@hivra.cloud",
  };
  execFileSync("git", ["-C", stageDir, "init", "-b", "main"], { stdio: "pipe", env: gitEnv });
  execFileSync("git", ["-C", stageDir, "add", "-f", "-A"], { stdio: "pipe", env: gitEnv });

  const hygieneFindings = inspectPublicTree(stageDir, { allowPrivateManagedPaths: false });
  if (hygieneFindings.length > 0) {
    throw new Error(`[${spec.repoName}] public-tree-hygiene blocked standalone staging: ${JSON.stringify(hygieneFindings)}`);
  }

  const forbidden = scanForbiddenStandaloneContent(
    stageDir,
    stagedEntries.map((e) => e.path),
  );
  if (forbidden.length > 0) {
    throw new Error(`[${spec.repoName}] Forbidden content in standalone staging: ${JSON.stringify(forbidden)}`);
  }

  const gitleaksStatus = runGitleaks
    ? runFailClosedGitleaks(stageDir, path.join(sourceRoot, ".gitleaks.toml"), requireGitleaks)
    : "skipped";

  let npmTestStatus = "skipped";
  let pythonTestStatus = spec.pythonTestArgs ? "skipped" : "n/a";
  let npmPackDryRunStatus = "skipped";
  if (verify) {
    const cleanTestEnv = { ...process.env };
    delete cleanTestEnv.NODE_TEST_CONTEXT;
    const runVerifyCommand = (cmd, cmdArgs, label) => {
      try {
        return execFileSync(cmd, cmdArgs, {
          cwd: stageDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: cleanTestEnv,
        });
      } catch (err) {
        const out = typeof err?.stdout === "string" ? err.stdout : Buffer.isBuffer(err?.stdout) ? err.stdout.toString("utf8") : "";
        const errOut = typeof err?.stderr === "string" ? err.stderr : Buffer.isBuffer(err?.stderr) ? err.stderr.toString("utf8") : "";
        throw new Error(
          `[${spec.repoName}] ${label} failed (exit ${err?.status ?? "unknown"}):\n${out}${errOut ? `\n--- stderr ---\n${errOut}` : ""}`.trim(),
        );
      }
    };
    runVerifyCommand("npm", ["test"], "npm test");
    npmTestStatus = "pass";
    if (spec.pythonTestArgs) {
      runVerifyCommand("python3", spec.pythonTestArgs, "python3 tests");
      pythonTestStatus = "pass";
    }
    const packStdout = runVerifyCommand("npm", ["pack", "--dry-run", "--json"], "npm pack --dry-run --json");
    const packEntries = JSON.parse(packStdout);
    if (!Array.isArray(packEntries) || packEntries.length !== 1 || !Array.isArray(packEntries[0]?.files)) {
      throw new Error(`[${spec.repoName}] Unexpected npm pack --dry-run --json output.`);
    }
    const forbiddenPackPaths = packEntries[0].files
      .map((f) => String(f.path || ""))
      .filter(
        (p) =>
          p.startsWith(".github/") ||
          /(?:^|\/)test\//.test(p) ||
          /\.test\.[cm]?[jt]sx?$/.test(p) ||
          /(?:^|\/)test_[^/]+\.py$/.test(p) ||
          /_test\.go$/.test(p),
      );
    if (forbiddenPackPaths.length > 0) {
      throw new Error(
        `[${spec.repoName}] npm pack tarball contains forbidden CI/test files: ${JSON.stringify(forbiddenPackPaths)}`,
      );
    }
    const leakedMediaPaths = packEntries[0].files
      .map((f) => String(f.path || ""))
      .filter((p) => /(?:^|\/)docs\/assets\//.test(p));
    if (leakedMediaPaths.length > 0) {
      throw new Error(
        `[${spec.repoName}] npm pack tarball contains forbidden docs/assets media files: ${JSON.stringify(leakedMediaPaths)}`,
      );
    }
    npmPackDryRunStatus = "pass";
  }

  const manifest = {
    schemaVersion: 1,
    repoName: spec.repoName,
    targetRepo: spec.targetRepo,
    packageName: spec.packageName,
    status: "staged",
    publishHold: true,
    remotesConfigured: 0,
    fileCount: stagedEntries.length,
    manifestSha256: manifestHash,
    checks: {
      publicTreeHygiene: "pass",
      forbiddenStrings: "pass",
      gitleaks: gitleaksStatus,
      npmTest: npmTestStatus,
      pythonTest: pythonTestStatus,
      npmPackDryRun: npmPackDryRunStatus,
    },
    files: stagedEntries,
  };

  return { stageDir, manifest };
}

export function stageSingleSuiteRepo(
  repoName,
  {
    sourceRoot = REPO_ROOT,
    outDir,
    driveSourceDir,
    verify = true,
    runGitleaks = true,
    requireGitleaks = true,
    skipMissingDrive = false,
  } = {},
) {
  const spec = SUITE_SPECS[repoName];
  if (!spec) {
    throw new Error(`Unknown suite repo "${repoName}". Expected one of: ${SUITE_REPO_NAMES.join(", ")}`);
  }

  const rootLicensePath = path.join(sourceRoot, "LICENSE");
  if (lstatSync(rootLicensePath).isSymbolicLink() || !lstatSync(rootLicensePath).isFile()) {
    throw new Error("Root LICENSE must be a regular file (symlinks refused).");
  }
  const licenseBytes = readFileSync(rootLicensePath);
  if (sha256(licenseBytes) !== EXPECTED_APACHE_LICENSE_SHA256) {
    throw new Error("Root LICENSE digest does not match authoritative Apache-2.0 text.");
  }

  if (spec.isDriveAdapter) {
    const resolvedDriveDir = driveSourceDir
      ? path.resolve(driveSourceDir)
      : path.join(sourceRoot, "services", "hivra-drive");
    if (!pathExistsIncludingSymlink(resolvedDriveDir)) {
      if (skipMissingDrive && !driveSourceDir) {
        return {
          stageDir: null,
          manifest: {
            schemaVersion: 1,
            repoName: spec.repoName,
            targetRepo: spec.targetRepo,
            packageName: spec.packageName,
            status: "skipped-publish-hold",
            reason: "services/hivra-drive is not present in this checkout (under Publish Hold); pass --drive-source <dir> to stage it locally.",
            publishHold: true,
            remotesConfigured: 0,
            fileCount: 0,
            manifestSha256: null,
            checks: {
              publicTreeHygiene: "skipped",
              forbiddenStrings: "skipped",
              gitleaks: "skipped",
              npmTest: "skipped",
              pythonTest: "n/a",
              npmPackDryRun: "skipped",
            },
            files: [],
          },
        };
      }
      throw new Error(
        `hivra-drive source directory not found at ${resolvedDriveDir}. Pass --drive-source <dir> when staging outside a checkout containing services/hivra-drive.`,
      );
    }
    const driveStat = lstatSync(resolvedDriveDir);
    if (driveStat.isSymbolicLink() || !driveStat.isDirectory()) {
      throw new Error("hivra-drive source root must be a regular directory (symlinks refused).");
    }
    const stageDir = assertSafeStageDir(sourceRoot, outDir);
    return stageDriveAdapterRepo({
      sourceRoot,
      driveSourceDir: resolvedDriveDir,
      stageDir,
      licenseBytes,
      verify,
      runGitleaks,
      requireGitleaks,
    });
  }

  const stageDir = assertSafeStageDir(sourceRoot, outDir);
  mkdirSync(stageDir, { recursive: true });

  let succeeded = false;
  try {
    const writtenPaths = new Set();
    const stagedEntries = [];
    const writeStaged = (rel, rawBytes, mode = 0o644) => {
      if (writtenPaths.has(rel)) return;
      writtenPaths.add(rel);
      const bytes = sanitizeStagedBytes(rel, rawBytes, spec.repoName);
      const target = path.join(stageDir, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, bytes);
      chmodSync(target, mode);
      stagedEntries.push({ path: rel, bytes: bytes.length, sha256: sha256(bytes), mode: mode.toString(8) });
    };

    // 1. Copy full service directories mapped to this tool
    for (const serviceRel of spec.serviceDirs) {
      const absServiceDir = path.join(sourceRoot, serviceRel);
      if (lstatSync(absServiceDir).isSymbolicLink() || !lstatSync(absServiceDir).isDirectory()) {
        throw new Error(`Service directory must be a regular directory: ${serviceRel}`);
      }
      for (const file of collectRegularFiles(absServiceDir)) {
        writeStaged(`${serviceRel}/${file.rel}`, readFileSync(file.abs), file.mode);
      }
    }

    // 2. Copy CLI entry modules and their transitive relative-import closure
    const extraClosureDirsSet = new Set();
    if (spec.cliEntryFiles.length > 0) {
      for (const file of resolveCliImportClosure(sourceRoot, spec.cliEntryFiles, {
        excludePrefixes: spec.excludeImportPrefixes || [],
      })) {
        writeStaged(file.rel, readFileSync(file.abs), file.mode);
        if (!file.rel.startsWith("services/hivra-cli/src/")) {
          const coveredByServiceDir = (spec.serviceDirs || []).some((d) => file.rel.startsWith(`${d}/`));
          if (!coveredByServiceDir) {
            const match = file.rel.match(/^(services\/[^/]+\/src\/)/);
            extraClosureDirsSet.add(match ? match[1] : file.rel);
          }
        }
      }
    }
    const extraClosureDirs = [...extraClosureDirsSet].sort();

    // 2b. Copy explicit standalone extra files (e.g., standalone CLI entrypoints and demo assets)
    const realSourceRoot = realpathSync(sourceRoot);
    const realStageDir = realpathSync(stageDir);
    for (const extra of spec.extraFiles || []) {
      const relParts = String(extra.src || "").split("/").filter(Boolean);
      if (relParts.length === 0 || relParts.some((p) => p === "." || p === "..")) {
        throw new Error(`Invalid extra staged source path: ${extra.src}`);
      }
      let walk = realSourceRoot;
      for (const part of relParts) {
        walk = path.join(walk, part);
        if (lstatSync(walk).isSymbolicLink()) {
          throw new Error(`Extra staged file or ancestor must not be a symlink: ${extra.src}`);
        }
      }
      const absExtra = walk;
      const lstat = lstatSync(absExtra);
      if (!lstat.isFile()) {
        throw new Error(`Extra staged file must be a regular file: ${extra.src}`);
      }
      if (!isInside(realSourceRoot, realpathSync(absExtra))) {
        throw new Error(`Extra staged file escaped source root: ${extra.src}`);
      }
      const destNorm = String(extra.dest || "").replace(/\\/g, "/");
      const destParts = destNorm.split("/");
      if (
        !destNorm ||
        path.isAbsolute(destNorm) ||
        destParts.some((p) => !p || p === "." || p === "..")
      ) {
        throw new Error(`Invalid extra staged destination path: ${extra.dest}`);
      }
      const destAbs = path.resolve(realStageDir, destNorm);
      if (destAbs === realStageDir || !isInside(realStageDir, destAbs)) {
        throw new Error(`Extra staged destination escaped stage root: ${extra.dest}`);
      }
      const canonicalDestRel = path.relative(realStageDir, destAbs).replace(/\\/g, "/");
      const mode = typeof extra.mode === "number" ? extra.mode : lstat.mode & 0o111 ? 0o755 : 0o644;
      writeStaged(canonicalDestRel, readFileSync(absExtra), mode);
    }

    // 3. Emit standalone repository scaffolding & runnable standalone test
    const testFile = buildStandaloneTestFile(spec.repoName);
    writeStaged(testFile.rel, Buffer.from(testFile.content, "utf8"), 0o644);
    writeStaged("package.json", Buffer.from(buildStandalonePackageJson(spec, extraClosureDirs), "utf8"), 0o644);
    writeStaged("README.md", Buffer.from(buildStandaloneReadme(spec), "utf8"), 0o644);
    writeStaged("LICENSE", licenseBytes, 0o644);
    writeStaged("SECURITY.md", Buffer.from(buildStandaloneSecurityMd(spec), "utf8"), 0o644);
    writeStaged(".gitignore", Buffer.from(buildStandaloneGitignore(), "utf8"), 0o644);
    writeStaged(".github/workflows/ci.yml", Buffer.from(buildStandaloneCiWorkflow(spec), "utf8"), 0o644);

    const result = finalizeAndVerifyStage({
      sourceRoot,
      spec,
      stageDir,
      stagedEntries,
      verify,
      runGitleaks,
      requireGitleaks,
    });
    succeeded = true;
    return result;
  } finally {
    if (!succeeded) {
      rmSync(stageDir, { recursive: true, force: true });
    }
  }
}

export function stageHivraSuiteRepos({
  repo = "all",
  sourceRoot = REPO_ROOT,
  outDir,
  driveSourceDir,
  check = false,
  verify = true,
  runGitleaks = true,
  requireGitleaks = true,
} = {}) {
  const targets = repo === "all" ? [...SUITE_REPO_NAMES] : [repo];
  for (const name of targets) {
    if (!SUITE_SPECS[name]) {
      throw new Error(`Unknown --repo "${name}". Expected "all" or one of: ${SUITE_REPO_NAMES.join(", ")}`);
    }
  }

  const effectiveVerify = check ? true : verify;
  let rootStageDir;
  let ephemeral = false;
  if (outDir) {
    rootStageDir = assertSafeStageDir(sourceRoot, outDir);
    mkdirSync(rootStageDir, { recursive: true });
  } else if (check) {
    rootStageDir = mkdtempSync(path.join(os.tmpdir(), "hivra-suite-check-"));
    ephemeral = true;
  } else {
    throw new Error("Either --out <dir> or --check is required.");
  }

  const results = [];
  let succeeded = false;
  try {
    for (const name of targets) {
      const repoOutDir = path.join(rootStageDir, name);
      const res = stageSingleSuiteRepo(name, {
        sourceRoot,
        outDir: repoOutDir,
        driveSourceDir,
        verify: effectiveVerify,
        runGitleaks,
        requireGitleaks,
        skipMissingDrive: repo === "all" && !driveSourceDir,
      });
      results.push(res.manifest);
    }

    const suiteManifest = {
      schemaVersion: 1,
      publishHold: true,
      remotesConfigured: 0,
      repoSelection: repo,
      outDir: ephemeral ? null : rootStageDir,
      stagedCount: results.filter((r) => r.status === "staged").length,
      skippedCount: results.filter((r) => r.status !== "staged").length,
      repos: results,
    };
    succeeded = true;
    return { rootStageDir: ephemeral ? null : rootStageDir, manifest: suiteManifest };
  } finally {
    if (ephemeral || !succeeded) {
      rmSync(rootStageDir, { recursive: true, force: true });
    }
  }
}

export function parseCliArgs(argv) {
  let repo = "all";
  let outDir = "";
  let driveSourceDir = "";
  let check = false;
  let verify = true;
  let requireGitleaks = true;
  let list = false;
  let help = false;

  const requireFlagValue = (flag, nextVal) => {
    if (!nextVal || nextVal.startsWith("-")) {
      throw new Error(`Missing value for ${flag}.`);
    }
    return nextVal;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--repo") {
      repo = requireFlagValue(arg, argv[i + 1]);
      i += 1;
    } else if (arg === "--out") {
      outDir = requireFlagValue(arg, argv[i + 1]);
      i += 1;
    } else if (arg === "--drive-source") {
      driveSourceDir = requireFlagValue(arg, argv[i + 1]);
      i += 1;
    } else if (arg === "--check") {
      check = true;
    } else if (arg === "--verify") {
      verify = true;
    } else if (arg === "--no-verify") {
      verify = false;
    } else if (arg === "--allow-missing-gitleaks") {
      requireGitleaks = false;
    } else if (arg === "--list") {
      list = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else {
      throw new Error(
        `Unsupported argument "${arg}". Usage: node scripts/release/stage-hivra-suite-repos.mjs [--repo <name|all>] [--out <dir>] [--check] [--drive-source <dir>] [--no-verify] [--allow-missing-gitleaks] [--list]`,
      );
    }
  }

  return { repo, outDir, driveSourceDir: driveSourceDir || undefined, check, verify, requireGitleaks, list, help };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(
      [
        "Stage and verify standalone open-source Hivra Suite repositories locally (STRICT PUBLISH HOLD: 0 remotes, 0 push).",
        "",
        "Usage:",
        "  node scripts/release/stage-hivra-suite-repos.mjs --repo <name|all> --out <dir> [--check] [--drive-source <dir>]",
        "  node scripts/release/stage-hivra-suite-repos.mjs --repo <name|all> --check [--drive-source <dir>]",
        "",
        `Repos: ${SUITE_REPO_NAMES.join(", ")}`,
        "",
      ].join("\n"),
    );
    return;
  }
  if (parsed.list) {
    process.stdout.write(
      `${JSON.stringify(
        SUITE_REPO_NAMES.map((name) => ({
          repoName: SUITE_SPECS[name].repoName,
          targetRepo: SUITE_SPECS[name].targetRepo,
          packageName: SUITE_SPECS[name].packageName,
          serviceDirs: SUITE_SPECS[name].serviceDirs,
          cliEntryFiles: SUITE_SPECS[name].cliEntryFiles,
        })),
        null,
        2,
      )}\n`,
    );
    return;
  }

  const result = stageHivraSuiteRepos({
    repo: parsed.repo,
    outDir: parsed.outDir || undefined,
    driveSourceDir: parsed.driveSourceDir,
    check: parsed.check,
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
