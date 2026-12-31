#!/usr/bin/env node
/**
 * Deterministic local staging & verification pipeline for the 7 standalone
 * open-source Hivra Suite repositories (Apache-2.0):
 *   1. ashneil12/hivra-memory
 *   2. ashneil12/hivra-drive
 *   3. ashneil12/hivra-fleet
 *   4. ashneil12/hivra-vault
 *   5. ashneil12/hivra-mesh
 *   6. ashneil12/hivra-beam
 *   7. ashneil12/hivra-verify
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
    targetRepo: "ashneil12/hivra-memory",
    packageName: "@hivra/memory",
    version: "0.1.0",
    description: "Cross-agent persistent memory, local knowledge graph, MCP bridge, and self-hostable sync worker.",
    serviceDirs: [
      "services/hivra-agent-link",
      "services/memory-worker",
      "services/gbrain-self-host",
    ],
    cliEntryFiles: [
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
      "hivra-agent-link": "./services/hivra-agent-link/bin/hivra-agent-link.mjs",
    },
    extraFiles: [
      {
        src: "docs/assets/suite/hivra-memory/demo.gif",
        dest: "docs/assets/demo.gif",
        mode: 0o644,
      },
    ],
    testCommand:
      "node --test test/standalone-memory.test.mjs services/hivra-agent-link/test/capture-hook.test.mjs services/hivra-agent-link/test/link.test.mjs services/hivra-agent-link/test/local-cli-summarizer.test.mjs",
    extraCiSteps: [],
  },
  "hivra-drive": {
    repoName: "hivra-drive",
    targetRepo: "ashneil12/hivra-drive",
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
    targetRepo: "ashneil12/hivra-fleet",
    packageName: "@hivra/fleet",
    version: "0.1.0",
    description: "Spare-laptop and server pooled Host Mode daemon, LAN discovery, tailnet detection, and outbound NAT-friendly connector.",
    serviceDirs: ["services/host-connector"],
    cliEntryFiles: [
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
    targetRepo: "ashneil12/hivra-vault",
    packageName: "@hivra/vault",
    version: "0.1.0",
    description: "Secret redaction, capability-scoped path broker, and egress allowlist proxy for AI agents.",
    serviceDirs: [],
    cliEntryFiles: [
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
    ],
    testCommand: "node --test test/standalone-vault.test.mjs",
    extraCiSteps: [],
  },
  "hivra-mesh": {
    repoName: "hivra-mesh",
    targetRepo: "ashneil12/hivra-mesh",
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
    ],
    exports: {
      "./mesh-daemon": "./services/hivra-cli/src/mesh-daemon.mjs",
      "./mesh-client": "./services/hivra-cli/src/mesh-client.mjs",
      "./mesh-sessions": "./services/hivra-cli/src/mesh-sessions.mjs",
      "./mesh-wake": "./services/hivra-cli/src/mesh-wake.mjs",
      "./mesh-autostart": "./services/hivra-cli/src/mesh-autostart.mjs",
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
    ],
    testCommand: "node --test test/standalone-mesh.test.mjs",
    extraCiSteps: [],
  },
  "hivra-beam": {
    repoName: "hivra-beam",
    targetRepo: "ashneil12/hivra-beam",
    packageName: "@hivra/beam",
    version: "0.1.0",
    description: "Local-to-cloud agent session move engine, portable bundles, project sync, and PTY session daemon.",
    serviceDirs: ["services/hivra-sessiond"],
    cliEntryFiles: [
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
    targetRepo: "ashneil12/hivra-verify",
    packageName: "@hivra/verify",
    version: "0.1.0",
    description: "Immutable goal contracts, signed test and browser QA receipts, and accountability gates for autonomous agents.",
    serviceDirs: [],
    cliEntryFiles: [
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

export function resolveCliImportClosure(sourceRoot, entryFiles) {
  const realServicesRoot = realpathSync(path.join(sourceRoot, "services"));
  const cliSrcRoot = path.join(sourceRoot, "services", "hivra-cli", "src");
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
    seen.add(abs);
    const text = readFileSync(abs, "utf8");
    for (const specifier of extractRelativeImports(text)) {
      const target = path.resolve(path.dirname(abs), specifier);
      if (pathExistsIncludingSymlink(target) && !seen.has(target)) {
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

function sanitizeStagedBytes(relPath, bytes) {
  if (bytes.includes(0)) return bytes;
  const text = bytes.toString("utf8");
  let next = text;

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
        "[relay](https://github.com/ashneil12/hivra/tree/main/services/host-relay-worker)",
      )
      .replace(
        /`dashboard\/bootstrap\/home-connector\/`/g,
        "[the Hivra control plane (`home-connector`)](https://github.com/ashneil12/hivra/tree/main/dashboard/bootstrap/home-connector)",
      )
      .replace(
        /`dashboard\/bootstrap\/local-bridge\/`/g,
        "[the Hivra control plane (`local-bridge`)](https://github.com/ashneil12/hivra/tree/main/dashboard/bootstrap/local-bridge)",
      );
  } else if (relPath === "services/hivra-cli/src/host-daemon.mjs") {
    next = next.replace(
      /\n  "https:\/\/canary\.hermesos\.cloud": \{\n    origin: "https:\/\/canary\.hermesos\.cloud",\n    claimUrl: "https:\/\/canary\.hermesos\.cloud\/api\/infrastructure\/lan-hosts\/claim",\n  \},/g,
      "",
    );
  } else if (relPath === "services/hivra-sessiond/README.md") {
    next = next
      .replace(/\u2014/g, " - ")
      .replace(
        /\(\.\.\/\.\.\/docs\/superpowers\/specs\/2026-12-03-rex-class-sessions-and-agent-stack\.md\)/g,
        "(https://github.com/ashneil12/hivra/blob/main/docs/superpowers/specs/2026-12-03-rex-class-sessions-and-agent-stack.md)",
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

function buildStandalonePackageJson(spec) {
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
  const usageByRepo = {
    "hivra-memory": [
      '<p align="center">',
      '  <img src="docs/assets/demo.gif" alt="Hivra Memory cross-agent Ed25519 sync and recall demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution showing the cross-agent Ed25519 sync workflow (<code>hivra-agent-link init</code>, <code>hivra-mem remember</code>, <code>recall</code>, <code>brief</code>, <code>status</code>) alongside zero-config local-first markdown memory below.</sub>",
      "</p>",
      "",
      "Give every AI coding agent (Claude Code, Codex, OpenCode, Cursor, Gemini CLI, or custom agents) durable, cross-session memory, episodic zoom timelines, workflow handoffs, and a self-hostable knowledge graph with zero vendor lock-in.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-memory.git",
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
      '  <img src="docs/assets/demo.gif" alt="Hivra Fleet CLI hardware inspection, subnet, daemon, and UDP discovery demo" width="860" />',
      "  <br />",
      "  <sub>Real CLI execution: <code>hivra-fleet inspect</code>, <code>subnet</code>, live <code>daemon</code>, UDP LAN <code>discover</code>, <code>pair-code</code>, and <code>python3 services/host-connector/hivra_connector.py version</code>.</sub>",
      "</p>",
      "",
      "Turn spare laptops, desktops, and home/office Linux servers into pooled agent-compute hosts with LAN multicast auto-discovery, Tailscale detection, non-colliding Docker subnets, and an outbound NAT-friendly Python connector that needs zero open inbound ports.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+ & Python 3.8+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-fleet.git",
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
      'hivra-fleet daemon --name "lab-box" --port 41235      # Start Host Mode HTTP + LAN beacon daemon (alias: up)',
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
      "| **Fleet CLI** | `bin/hivra-fleet.mjs` | Zero-dep CLI for host inspection, tailnet check, LAN discovery, pairing codes, subnets, and daemon startup |",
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
      "Protect AI coding agents and developer machines with deterministic secret redaction, a capability-scoped filesystem path broker that blocks `.ssh`, `.aws`, and `.env` access, and an HTTP/CONNECT egress allowlist proxy that blocks private and loopback SSRF targets.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-vault.git",
      "cd hivra-vault",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      'printf \'Authorization: Bearer demo_token_1234567890\\nurl=https://alice:s3cr3t@api.example.test/v1\\n\' | node bin/hivra-vault.mjs redact',
      "node bin/hivra-vault.mjs check-path ./README.md --root .",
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
      "hivra-vault redact [--file <path>] [--from-env] [--secret-env <VAR,...>] [--json]  # Scrub secrets from stdin or file",
      "hivra-vault check-path <path> [--root <dir,...>] [--require-roots] [--json]        # Verify path policy (exit 0 allowed, 1 denied)",
      "hivra-vault check-egress <host-or-url> [--allow <domain,...>] [--json]             # Verify domain allowlist & SSRF blocks",
      "hivra-vault proxy [--host 127.0.0.1] [--port 0] [--allow github.com,*.github.com]  # Start local egress allowlist proxy (Ctrl+C to stop)",
      "hivra-vault --version                                                              # Print CLI version",
      "```",
      "",
      "### Programmatic Node ESM Exports",
      "",
      "```js",
      'import { SecretRedactor } from "./services/hivra-cli/src/redactor.mjs";',
      'import { createCapabilityBroker } from "./services/hivra-cli/src/capability-broker.mjs";',
      'import { createEgressAllowlistProxy, isReservedOrPrivateAddress } from "./services/hivra-cli/src/egress-proxy.mjs";',
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Vault CLI** | `bin/hivra-vault.mjs` | Zero-dep CLI for secret redaction, capability path checks, egress SSRF checks, and local allowlist proxy |",
      "| **Secret Redactor** | `services/hivra-cli/src/redactor.mjs` | Deterministic redaction for tokens, URL credentials, auth headers, and PEM private keys |",
      "| **Capability Broker** | `services/hivra-cli/src/capability-broker.mjs` | Symlink-aware root boundary enforcement blocking `.ssh`, `.aws`, `.gnupg`, `.kube`, and `.env` files |",
      "| **Egress Allowlist Proxy** | `services/hivra-cli/src/egress-proxy.mjs` | HTTP/CONNECT domain-allowlist proxy with connect-time DNS SSRF protection |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
    "hivra-mesh": [
      "Connect local and cloud coding agents (Claude Code, Codex, Antigravity, or custom workers) over a lightweight Unix-socket peer mesh with hop-depth limits, presence tracking, session discovery, wake queueing, and platform autostart diagnostics.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-mesh.git",
      "cd hivra-mesh",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      "node bin/hivra-mesh.mjs peer-id --runtime codex --cwd .",
      "node bin/hivra-mesh.mjs sessions --limit 10",
      "node bin/hivra-mesh.mjs autostart",
      "node bin/hivra-mesh.mjs daemon --socket /tmp/hivra-mesh-demo.sock --no-cloud --no-persistence",
      "",
      "# Option B: install the `hivra-mesh` command globally from source",
      "npm install -g .",
      "hivra-mesh --version",
      "```",
      "",
      "### CLI Commands (`hivra-mesh`)",
      "",
      "```bash",
      "hivra-mesh peer-id [--runtime codex] [--cwd .] [--json]                     # Derive deterministic local peer ID",
      "hivra-mesh sessions [--runtime all|claude|codex|antigravity] [--json]       # Discover local coding-agent sessions",
      "hivra-mesh autostart [--platform darwin|linux|win32] [--json]               # Inspect launchd/systemd autostart status",
      "hivra-mesh daemon [--socket <path>] [--no-cloud] [--no-persistence] [--json]# Start local mesh daemon (Ctrl+C to stop; alias: up)",
      "hivra-mesh status [--socket <path>] [--json]                                # Check mesh daemon health and invariants",
      "hivra-mesh presence --peer <id> --runtime codex [--socket <path>] [--json]  # Register or refresh peer presence",
      "hivra-mesh peers [--socket <path>] [--location local|cloud|all] [--json]    # List active mesh peers",
      'hivra-mesh send --to <peer-id> --message "Review ready" [--socket <path>]   # Send a peer message',
      "hivra-mesh inbox --peer <id> [--ack] [--all] [--socket <path>] [--json]     # Read peer inbox messages",
      "hivra-mesh stop [--socket <path>] [--json]                                  # Stop a running local mesh daemon",
      "```",
      "",
      "### Programmatic Node ESM Exports",
      "",
      "```js",
      'import { startMeshDaemon, MAX_HOP_DEPTH } from "./services/hivra-cli/src/mesh-daemon.mjs";',
      'import { deriveLocalPeerId, reportPresence, sendPeerMessage, readPeerInbox } from "./services/hivra-cli/src/mesh-client.mjs";',
      'import { discoverLocalSessions } from "./services/hivra-cli/src/mesh-sessions.mjs";',
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Mesh CLI** | `bin/hivra-mesh.mjs` | Zero-dep CLI for peer IDs, session discovery, daemon lifecycle, presence, and peer messaging |",
      "| **Mesh Daemon & Client** | `services/hivra-cli/src/mesh-daemon.mjs`, `mesh-client.mjs` | Local Unix-socket HTTP mesh broker with hop limits, presence TTLs, channels, and artifact relay |",
      "| **Sessions, Wake & Autostart** | `services/hivra-cli/src/mesh-sessions.mjs`, `mesh-wake.mjs`, `mesh-autostart.mjs` | Local coding-agent session discovery, coalesced wake queueing, and platform autostart helpers |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
    "hivra-beam": [
      "Move live coding-agent workspaces cleanly between local laptops and cloud sandboxes with secret-excluded move bundles, SHA-256 verified portable ZIP archives, validated Mutagen project-sync plans, explicit session permission tiers, and a zero-dependency Go PTY session daemon.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+ & Go 1.24+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-beam.git",
      "cd hivra-beam",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      "node bin/hivra-beam.mjs check-secret .env",
      "node bin/hivra-beam.mjs pack --cwd . --runtime codex --out /tmp/beam-demo.b64",
      "node bin/hivra-beam.mjs inspect-bundle /tmp/beam-demo.b64",
      "node bin/hivra-beam.mjs policy get",
      "",
      "# Option B: install the `hivra-beam` command globally from source",
      "npm install -g .",
      "hivra-beam --version",
      "```",
      "",
      "### CLI Commands (`hivra-beam`)",
      "",
      "```bash",
      "hivra-beam check-secret <rel-path> [--json]                                         # Check whether a path is excluded as a secret",
      "hivra-beam pack [--cwd .] [--runtime codex] [--out <file>] [--json]                 # Build a secret-scrubbed move bundle",
      "hivra-beam inspect-bundle <file> [--json]                                           # Inspect a saved move bundle",
      "hivra-beam export --workspace <dir> --out <bundle.zip> [--secret-keys K1,K2]        # Export SHA-256 portable workspace ZIP",
      "hivra-beam import --bundle <bundle.zip> --target <dir> [--json]                     # Verify checksums and unpack ZIP safely",
      "hivra-beam sync-plan --slug app-1 --alpha . --peer worker@host:/srv/app [--json]    # Preview validated Mutagen sync args",
      "hivra-beam policy [get|set observe|workspace-coop|fleet-operator] [--json]          # Inspect or set session permission tier",
      "hivra-beam --version                                                                # Print CLI version",
      "```",
      "",
      "### Go PTY Session Daemon (`services/hivra-sessiond/`, Go 1.24+)",
      "",
      "Build and test the zero-dependency standard-library Go terminal session daemon and `hivra` attach companion:",
      "",
      "```bash",
      "cd services/hivra-sessiond",
      "go test -v ./...",
      "go build -o bin/hivra-sessiond ./cmd/hivra-sessiond",
      "go build -o bin/hivra ./cmd/hivra",
      "```",
      "",
      "See [`services/hivra-sessiond/README.md`](services/hivra-sessiond/README.md) for daemon usage and pane commands.",
      "",
      "### Programmatic Node ESM Exports",
      "",
      "```js",
      'import { buildMoveBundle, unpackMoveBundle, isSecretPath } from "./services/hivra-cli/src/move-engine.mjs";',
      'import { exportAgentBundle, importAgentBundle } from "./services/hivra-cli/src/portable-bundle.mjs";',
      'import { buildMutagenSyncCreateArgs } from "./services/hivra-cli/src/project-sync.mjs";',
      'import { readAgentPolicy, normalizePermissionTier } from "./services/hivra-cli/src/session-bridge.mjs";',
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Beam CLI** | `bin/hivra-beam.mjs` | Zero-dep CLI for secret checks, move-bundle pack/inspect, portable ZIP export/import, sync plans, and session policy |",
      "| **Move & Sync Engine** | `services/hivra-cli/src/` | `move-engine.mjs`, `portable-bundle.mjs`, `project-sync.mjs`, and `session-bridge.mjs` |",
      "| **Go PTY Session Daemon** | `services/hivra-sessiond/` | Stdlib-only Go 1.24+ durable PTY multiplexer daemon and attach companion |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "# Node CLI and module tests",
      "npm test",
      "",
      "# Go PTY session daemon tests (requires Go 1.24+)",
      "cd services/hivra-sessiond && go test ./...",
      "```",
    ],
    "hivra-verify": [
      "Keep autonomous coding agents honest with machine-checkable goal contracts, partial-completion drift detection, signed QA verification receipts, git diff audits, and command cheat detection.",
      "",
      "## 60-Second Quick Start (Fresh Clone, Node 22+)",
      "",
      "```bash",
      "git clone https://github.com/ashneil12/hivra-verify.git",
      "cd hivra-verify",
      "",
      "# Option A: run the standalone CLI directly from the checkout",
      "node bin/hivra-verify.mjs qa-plan init --out /tmp/qa-plan.json",
      "node bin/hivra-verify.mjs qa-plan validate /tmp/qa-plan.json",
      "node bin/hivra-verify.mjs qa-run /tmp/qa-plan.json --out /tmp/qa-receipt.json",
      "node bin/hivra-verify.mjs receipt-verify /tmp/qa-receipt.json",
      'node bin/hivra-verify.mjs partial-check --text "All 3 targets verified and passing."',
      "",
      "# Option B: install the `hivra-verify` command globally from source",
      "npm install -g .",
      "hivra-verify --version",
      "```",
      "",
      "### CLI Commands (`hivra-verify`)",
      "",
      "```bash",
      'hivra-verify goal-check --expected-count 3 --text "Verified 3 of 3 endpoints" [--json]  # Evaluate goal contract & drift',
      'hivra-verify partial-check --text "Completed 2 of 5 targets" [--json]                   # Detect partial-claim drift (exit 1 if found)',
      "hivra-verify qa-plan init [--env local] [--out plan.json] [--json]                      # Generate a starter QA plan",
      "hivra-verify qa-plan validate <plan.json> [--json]                                      # Validate QA plan schema & SHA-256",
      "hivra-verify qa-run <plan.json> [--out receipt.json] [--hmac-key-env VAR] [--json]      # Execute QA plan & emit signed receipt",
      "hivra-verify receipt-verify <receipt.json> [--hmac-key-env VAR] [--json]                # Cryptographically verify a QA receipt",
      'hivra-verify cheat-check "git commit --no-verify -m test" [--strict] [--json]           # Detect hook/exit-code bypass cheats',
      "hivra-verify diff-audit [--cwd .] [--json]                                              # Audit git diff for test removals/skips",
      'hivra-verify contract create --goal "Ship auth tests" --risk normal [--json]            # Create immutable HMAC-signed task contract',
      "hivra-verify contract status [--cwd .] [--json]                                         # Inspect active task contract integrity",
      "```",
      "",
      "### Programmatic Node ESM Exports",
      "",
      "```js",
      'import { normalizeGoalContract, evaluateGoalContract, detectPartialClaimsInTexts } from "./services/hivra-cli/src/goal-contract.mjs";',
      'import { buildStarterQaPlan, validateQaPlan, runQaPlan, verifyQaReceipt } from "./services/hivra-cli/src/qa/index.mjs";',
      'import { createTaskContract, inspectCommandForCheats, auditWorkspaceDiff } from "./services/hivra-cli/src/accountability/index.mjs";',
      "```",
      "",
      "### Included Components",
      "",
      "| Component | Path | What it provides |",
      "| --- | --- | --- |",
      "| **Verify CLI** | `bin/hivra-verify.mjs` | Zero-dep CLI for goal contracts, partial-claim checks, QA plan/run/receipt verification, cheat checks, and diff audits |",
      "| **Goal Contracts** | `services/hivra-cli/src/goal-contract.mjs` | Machine-checkable expectations, JSON path comparisons, and partial-claim detection |",
      "| **QA Harness & Receipts** | `services/hivra-cli/src/qa/` | Starter QA plans, local/browser execution helpers, and SHA-256 / HMAC-SHA256 verification receipts |",
      "| **Accountability Gates** | `services/hivra-cli/src/accountability/` | Immutable task contracts, workspace diff audits, protected suites, and failure ledgers |",
      "",
      "### Development & Tests",
      "",
      "```bash",
      "npm test",
      "```",
    ],
  };

  return [
    `# ${spec.repoName}`,
    "",
    spec.description,
    "",
    ...(usageByRepo[spec.repoName] || []),
    "",
    "## Use the Full Hivra Suite Together",
    "",
    `${spec.repoName} is an open-source, self-hostable module from the Hivra suite.`,
    "You can run it standalone here or use all Hivra tools together in one unified control plane and CLI:",
    "",
    "- Open-source monorepo: https://github.com/ashneil12/hivra",
    "- Hivra web app: https://hivra.cloud",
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

test("hivra-vault standalone CLI handles redact, check-path, check-egress, symlinked bin, EPIPE, and invalid args", () => {
  const helpOut = execFileSync(process.execPath, [VAULT_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-vault redact/);
  assert.match(helpOut, /hivra-vault check-egress/);

  const verOut = execFileSync(process.execPath, [VAULT_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-vault v\\d+\\.\\d+\\.\\d+/);

  // Symlinked global bin execution
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-vault-cli-"));
  try {
    const symlinkBin = path.join(tmp, "hivra-vault");
    fs.symlinkSync(VAULT_BIN, symlinkBin);
    const symVer = JSON.parse(execFileSync(process.execPath, [symlinkBin, "--version", "--json"], { encoding: "utf8" }));
    assert.equal(symVer.ok, true);
    assert.equal(symVer.data.name, "hivra-vault");

    // Stdin + --secret-env redaction
    const syntheticToken = ["hvk", "live", "a1b2c3d4e5f6g7h8i9j0"].join("_");
    const redactRes = spawnSync(
      process.execPath,
      [VAULT_BIN, "redact", "--secret-env", "DEMO_CUSTOM_SECRET", "--json"],
      {
        encoding: "utf8",
        input: \`tok=\${syntheticToken} custom=my-custom-secret-999\\n\`,
        env: { ...process.env, DEMO_CUSTOM_SECRET: "my-custom-secret-999" },
      },
    );
    assert.equal(redactRes.status, 0);
    const redactJson = JSON.parse(redactRes.stdout);
    assert.equal(redactJson.ok, true);
    assert.equal(redactJson.data.changed, true);
    assert.ok(!redactJson.data.redactedText.includes(syntheticToken));
    assert.ok(!redactJson.data.redactedText.includes("my-custom-secret-999"));

    // Symlink file refusal on redact --file
    const realFile = path.join(tmp, "safe.txt");
    const symFile = path.join(tmp, "link.txt");
    fs.writeFileSync(realFile, "hello\\n");
    fs.symlinkSync(realFile, symFile);
    const symFileRes = spawnSync(process.execPath, [VAULT_BIN, "redact", "--file", symFile, "--json"], { encoding: "utf8" });
    assert.equal(symFileRes.status, 2);
    assert.equal(JSON.parse(symFileRes.stdout).ok, false);

    // check-path allow and deny
    const envFile = path.join(tmp, ".env");
    fs.writeFileSync(envFile, "A=1\\n");
    const allowPath = spawnSync(
      process.execPath,
      [VAULT_BIN, "check-path", realFile, "--root", tmp, "--require-roots", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(allowPath.status, 0);
    assert.equal(JSON.parse(allowPath.stdout).data.allowed, true);

    const denyPath = spawnSync(
      process.execPath,
      [VAULT_BIN, "check-path", envFile, "--root", tmp, "--require-roots", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(denyPath.status, 1);
    assert.equal(JSON.parse(denyPath.stdout).data.allowed, false);

    // check-egress allow and SSRF deny
    const allowEgress = spawnSync(process.execPath, [VAULT_BIN, "check-egress", "https://api.github.com/repos", "--json"], {
      encoding: "utf8",
    });
    assert.equal(allowEgress.status, 0);
    assert.equal(JSON.parse(allowEgress.stdout).data.allowed, true);

    const denySsrf = spawnSync(process.execPath, [VAULT_BIN, "check-egress", "169.254.169.254", "--json"], {
      encoding: "utf8",
    });
    assert.equal(denySsrf.status, 1);
    assert.equal(JSON.parse(denySsrf.stdout).data.reason, "private_or_reserved_blocked");

    // EPIPE resilience
    const epipe = spawnSync("sh", ["-c", \`"\${process.execPath}" "\${VAULT_BIN}" --help | head -n 1\`], { encoding: "utf8" });
    assert.equal(epipe.status, 0);
    assert.match(epipe.stdout, /^hivra-vault/);

    // Invalid flags & args exit 2
    for (const badArgs of [
      ["bogus-cmd"],
      ["check-path"],
      ["check-egress"],
      ["redact", "--secret-env", "bad-name"],
      ["proxy", "--port", "99999"],
      ["redact", "--unknown-flag"],
      ["check-path", realFile, "extra"],
    ]) {
      const res = spawnSync(process.execPath, [VAULT_BIN, ...badArgs, "--json"], { encoding: "utf8" });
      assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
      assert.equal(JSON.parse(res.stdout).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hivra-vault proxy starts on ephemeral loopback port and exits 0 cleanly on SIGINT", async () => {
  const child = spawn(
    process.execPath,
    [VAULT_BIN, "proxy", "--host", "127.0.0.1", "--port", "0", "--allow", "github.com", "--json"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let errBuf = "";
  child.stderr.on("data", (chunk) => {
    errBuf += chunk.toString("utf8");
  });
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

  const exitRes = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(\`Proxy did not exit after SIGINT: \${errBuf}\`));
    }, 8_000);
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
});

test("hivra-mesh standalone CLI handles peer-id, sessions, autostart, symlinked bin, EPIPE, and invalid args", () => {
  const helpOut = execFileSync(process.execPath, [MESH_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-mesh daemon/);
  assert.match(helpOut, /hivra-mesh peer-id/);

  const verOut = execFileSync(process.execPath, [MESH_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-mesh v\\d+\\.\\d+\\.\\d+/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hm-cli-"));
  try {
    const symBin = path.join(tmp, "hivra-mesh");
    fs.symlinkSync(MESH_BIN, symBin);
    const peerRes = JSON.parse(
      execFileSync(process.execPath, [symBin, "peer-id", "--runtime", "codex", "--cwd", tmp, "--json"], { encoding: "utf8" }),
    );
    assert.equal(peerRes.ok, true);
    assert.equal(peerRes.data.runtime, "codex");
    assert.ok(typeof peerRes.data.peerId === "string" && peerRes.data.peerId.length > 0);

    const sessionsRes = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "sessions", "--limit", "5", "--json"], { encoding: "utf8" }),
    );
    assert.equal(sessionsRes.ok, true);
    assert.ok(Array.isArray(sessionsRes.data.sessions));

    const autoRes = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "autostart", "--platform", "linux", "--json"], { encoding: "utf8" }),
    );
    assert.equal(autoRes.ok, true);
    assert.equal(autoRes.data.platform, "linux");

    const epipe = spawnSync("sh", ["-c", \`"\${process.execPath}" "\${MESH_BIN}" --help | head -n 1\`], { encoding: "utf8" });
    assert.equal(epipe.status, 0);
    assert.match(epipe.stdout, /^hivra-mesh/);

    for (const badArgs of [
      ["bogus-cmd"],
      ["peer-id", "extra"],
      ["sessions", "--runtime", "invalid-rt"],
      ["sessions", "--limit", "999"],
      ["autostart", "--platform", "plan9"],
      ["presence"],
      ["send", "--to", "peer-a"],
      ["inbox"],
    ]) {
      const res = spawnSync(process.execPath, [MESH_BIN, ...badArgs, "--json"], { encoding: "utf8" });
      assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
      assert.equal(JSON.parse(res.stdout).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("hivra-mesh daemon supports live presence, peers, message round-trip, and clean SIGINT shutdown", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hm-"));
  const socketPath = path.join(tmp, "m.sock");
  const cliDir = path.join(tmp, "cli");
  fs.mkdirSync(cliDir, { recursive: true });
  try {
    const child = spawn(
      process.execPath,
      [MESH_BIN, "daemon", "--socket", socketPath, "--cli-dir", cliDir, "--no-cloud", "--no-persistence", "--json"],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let errBuf = "";
    child.stderr.on("data", (chunk) => {
      errBuf += chunk.toString("utf8");
    });
    const startup = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(\`Mesh daemon startup timeout. stdout=\${buf} stderr=\${errBuf}\`));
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
        reject(new Error(\`Mesh daemon exited early (code=\${code}, signal=\${signal}): \${errBuf}\`));
      });
    });
    assert.equal(startup.ok, true);
    assert.equal(startup.status, "running");

    const statusRes = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "status", "--socket", socketPath, "--json"], { encoding: "utf8" }),
    );
    assert.equal(statusRes.data.running, true);

    const presRes = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "presence", "--peer", "peer-alpha", "--runtime", "codex", "--socket", socketPath, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(presRes.ok, true);

    const peersRes = JSON.parse(
      execFileSync(process.execPath, [MESH_BIN, "peers", "--socket", socketPath, "--json"], { encoding: "utf8" }),
    );
    assert.equal(peersRes.ok, true);
    assert.ok(peersRes.data.peers.some((p) => p.peer_id === "peer-alpha"));

    const sendRes = JSON.parse(
      execFileSync(
        process.execPath,
        [
          MESH_BIN,
          "send",
          "--from",
          "peer-beta",
          "--to",
          "peer-alpha",
          "--message",
          "hello mesh",
          "--no-git",
          "--socket",
          socketPath,
          "--json",
        ],
        { encoding: "utf8" },
      ),
    );
    assert.equal(sendRes.ok, true);

    const inboxRes = JSON.parse(
      execFileSync(
        process.execPath,
        [MESH_BIN, "inbox", "--peer", "peer-alpha", "--ack", "--socket", socketPath, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(inboxRes.ok, true);
    assert.equal(inboxRes.data.count, 1);
    assert.equal(inboxRes.data.messages[0].body, "hello mesh");

    const exitRes = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error(\`Mesh daemon did not exit cleanly after SIGINT: \${errBuf}\`));
      }, 8_000);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
      child.kill("SIGINT");
    });
    assert.equal(exitRes.code, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

test("hivra-beam standalone CLI handles check-secret, pack/inspect, export/import, sync-plan, policy, symlinked bin, EPIPE, and invalid args", () => {
  const helpOut = execFileSync(process.execPath, [BEAM_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-beam pack/);
  assert.match(helpOut, /hivra-beam export/);

  const verOut = execFileSync(process.execPath, [BEAM_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-beam v\\d+\\.\\d+\\.\\d+/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-beam-cli-"));
  const wsDir = path.join(tmp, "ws");
  const importDir = path.join(tmp, "imported");
  const homeDir = path.join(tmp, "home");
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, "app.txt"), "hello portable beam\\n");
  fs.writeFileSync(path.join(wsDir, ".env"), "SECRET=skip\\n");

  try {
    const symBin = path.join(tmp, "hivra-beam");
    fs.symlinkSync(BEAM_BIN, symBin);
    const secretRes = JSON.parse(
      execFileSync(process.execPath, [symBin, "check-secret", ".env.production", "--json"], { encoding: "utf8" }),
    );
    assert.equal(secretRes.ok, true);
    assert.equal(secretRes.data.isSecret, true);

    const safeRes = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "check-secret", "src/main.mjs", "--json"], { encoding: "utf8" }),
    );
    assert.equal(safeRes.data.safeToPack, true);

    // Pack + inspect-bundle round-trip
    const bundleFile = path.join(tmp, "move.b64");
    const packRes = JSON.parse(
      execFileSync(
        process.execPath,
        [BEAM_BIN, "pack", "--cwd", wsDir, "--runtime", "codex", "--move-id", "beam-smoke-1", "--out", bundleFile, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(packRes.ok, true);
    assert.equal(packRes.data.moveId, "beam-smoke-1");
    assert.equal(fs.existsSync(bundleFile), true);

    const inspectRes = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "inspect-bundle", bundleFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(inspectRes.ok, true);
    assert.equal(inspectRes.data.moveId, "beam-smoke-1");
    assert.equal(inspectRes.data.runtime, "codex");

    // Export + import portable ZIP round-trip
    const zipFile = path.join(tmp, "agent.zip");
    const expRes = JSON.parse(
      execFileSync(
        process.execPath,
        [BEAM_BIN, "export", "--workspace", wsDir, "--out", zipFile, "--name", "demo-agent", "--secret-keys", "API_KEY", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(expRes.ok, true);
    assert.ok(expRes.data.fileCount >= 1);

    const impRes = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "import", "--bundle", zipFile, "--target", importDir, "--json"], {
        encoding: "utf8",
      }),
    );
    assert.equal(impRes.ok, true);
    assert.equal(fs.readFileSync(path.join(importDir, "app.txt"), "utf8"), "hello portable beam\\n");

    // sync-plan
    const syncRes = JSON.parse(
      execFileSync(
        process.execPath,
        [BEAM_BIN, "sync-plan", "--slug", "demo-app", "--alpha", wsDir, "--peer", "dev@box.example:/srv/demo", "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.data.sessionName, "hivra-demo-app");

    // policy set + get in isolated env
    const isolatedEnv = { ...process.env, HOME: homeDir, HIVRA_CONFIG_DIR: path.join(homeDir, ".hivra") };
    const setPol = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "policy", "set", "workspace-coop", "--json"], {
        encoding: "utf8",
        env: isolatedEnv,
      }),
    );
    assert.equal(setPol.ok, true);
    assert.equal(setPol.data.tier, "workspace-coop");

    const getPol = JSON.parse(
      execFileSync(process.execPath, [BEAM_BIN, "policy", "get", "--json"], { encoding: "utf8", env: isolatedEnv }),
    );
    assert.equal(getPol.ok, true);
    assert.equal(getPol.data.policy.tier, "workspace-coop");

    // EPIPE resilience
    const epipe = spawnSync("sh", ["-c", \`"\${process.execPath}" "\${BEAM_BIN}" --help | head -n 1\`], { encoding: "utf8" });
    assert.equal(epipe.status, 0);
    assert.match(epipe.stdout, /^hivra-beam/);

    // Invalid args exit 2
    for (const badArgs of [
      ["bogus-cmd"],
      ["check-secret"],
      ["pack", "--runtime", "invalid-rt"],
      ["inspect-bundle"],
      ["export", "--workspace", wsDir],
      ["sync-plan", "--slug", "../bad", "--alpha", wsDir, "--peer", "dev@box.example:/srv/demo"],
      ["policy", "set", "root-admin"],
    ]) {
      const res = spawnSync(process.execPath, [BEAM_BIN, ...badArgs, "--json"], { encoding: "utf8" });
      assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
      assert.equal(JSON.parse(res.stdout).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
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
    plan: { targetUrl: "http://127.0.0.1:3000", checks: [] },
    results: [],
    passed: true,
  });
  assert.ok(receipt);
  const verified = verifyQaReceipt(receipt);
  assert.ok(verified && typeof verified === "object");

  assert.equal(hasGitNoVerifyFlag("git commit --no-verify -m test"), true);
  assert.equal(hasGitNoVerifyFlag("git commit -m test"), false);
  const cheatCheck = inspectCommandForCheats({ command: "npm test || true" });
  assert.ok(cheatCheck && Array.isArray(cheatCheck.violations) && cheatCheck.violations.length >= 1);
});

test("hivra-verify standalone CLI handles goal-check, partial-check, qa-plan/qa-run/receipt-verify, cheat-check, contract, symlinked bin, EPIPE, and invalid args", () => {
  const helpOut = execFileSync(process.execPath, [VERIFY_BIN, "--help"], { encoding: "utf8" });
  assert.match(helpOut, /hivra-verify qa-run/);
  assert.match(helpOut, /hivra-verify receipt-verify/);

  const verOut = execFileSync(process.execPath, [VERIFY_BIN, "--version"], { encoding: "utf8" });
  assert.match(verOut, /^hivra-verify v\\d+\\.\\d+\\.\\d+/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-verify-cli-"));
  try {
    const symBin = path.join(tmp, "hivra-verify");
    fs.symlinkSync(VERIFY_BIN, symBin);
    const symVer = JSON.parse(execFileSync(process.execPath, [symBin, "--version", "--json"], { encoding: "utf8" }));
    assert.equal(symVer.ok, true);
    assert.equal(symVer.data.name, "hivra-verify");

    // partial-check clean vs detected
    const cleanPartial = spawnSync(
      process.execPath,
      [VERIFY_BIN, "partial-check", "--text", "All 4 targets verified.", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(cleanPartial.status, 0);
    assert.equal(JSON.parse(cleanPartial.stdout).data.clean, true);

    const dirtyPartial = spawnSync(
      process.execPath,
      [VERIFY_BIN, "partial-check", "--text", "Completed 2 of 5 targets, leaving the rest for later.", "--json"],
      { encoding: "utf8" },
    );
    assert.equal(dirtyPartial.status, 1);
    assert.equal(JSON.parse(dirtyPartial.stdout).data.clean, false);

    // qa-plan init -> validate -> qa-run (HMAC via env) -> receipt-verify (valid & tampered)
    const planFile = path.join(tmp, "plan.json");
    const receiptFile = path.join(tmp, "receipt.json");
    const initRes = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "qa-plan", "init", "--cwd", tmp, "--repo-name", "demo-repo", "--out", planFile, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(initRes.ok, true);

    const valRes = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "qa-plan", "validate", planFile, "--json"], { encoding: "utf8" }),
    );
    assert.equal(valRes.ok, true);
    assert.match(valRes.data.planSha256, /^[0-9a-f]{64}$/);

    const hmacEnv = { ...process.env, DEMO_QA_HMAC: "test-hmac-signing-key-2026" };
    const runRes = spawnSync(
      process.execPath,
      [VERIFY_BIN, "qa-run", planFile, "--cwd", tmp, "--out", receiptFile, "--hmac-key-env", "DEMO_QA_HMAC", "--json"],
      { encoding: "utf8", env: hmacEnv },
    );
    assert.equal(runRes.status, 0, \`qa-run failed: \${runRes.stdout} \${runRes.stderr}\`);
    const runJson = JSON.parse(runRes.stdout);
    assert.equal(runJson.ok, true);
    assert.equal(runJson.data.integrity.alg, "hmac-sha256");

    const verifyOk = spawnSync(
      process.execPath,
      [VERIFY_BIN, "receipt-verify", receiptFile, "--hmac-key-env", "DEMO_QA_HMAC", "--json"],
      { encoding: "utf8", env: hmacEnv },
    );
    assert.equal(verifyOk.status, 0);
    assert.equal(JSON.parse(verifyOk.stdout).data.valid, true);

    // Tamper with receipt and confirm rejection (exit 1)
    const tamperedPath = path.join(tmp, "tampered.json");
    const receiptObj = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
    receiptObj.payload.planTitle = "Tampered Plan";
    fs.writeFileSync(tamperedPath, JSON.stringify(receiptObj, null, 2));
    const verifyBad = spawnSync(
      process.execPath,
      [VERIFY_BIN, "receipt-verify", tamperedPath, "--hmac-key-env", "DEMO_QA_HMAC", "--json"],
      { encoding: "utf8", env: hmacEnv },
    );
    assert.equal(verifyBad.status, 1);
    assert.equal(JSON.parse(verifyBad.stdout).data.valid, false);

    // cheat-check clean vs blocked
    const cheatClean = spawnSync(process.execPath, [VERIFY_BIN, "cheat-check", "npm test", "--json"], { encoding: "utf8" });
    assert.equal(cheatClean.status, 0);
    const cheatBad = spawnSync(process.execPath, [VERIFY_BIN, "cheat-check", "git commit --no-verify -m x", "--json"], {
      encoding: "utf8",
    });
    assert.equal(cheatBad.status, 1);
    assert.equal(JSON.parse(cheatBad.stdout).data.clean, false);

    // diff-audit on non-git tmp dir
    const diffRes = spawnSync(process.execPath, [VERIFY_BIN, "diff-audit", "--cwd", tmp, "--json"], { encoding: "utf8" });
    assert.equal(diffRes.status, 0);

    // contract create + status in isolated dir
    const accDir = path.join(tmp, "acc");
    const created = JSON.parse(
      execFileSync(
        process.execPath,
        [VERIFY_BIN, "contract", "create", "--goal", "Verify auth tests", "--risk", "normal", "--cwd", tmp, "--dir", accDir, "--json"],
        { encoding: "utf8" },
      ),
    );
    assert.equal(created.ok, true);
    const statusRes = JSON.parse(
      execFileSync(process.execPath, [VERIFY_BIN, "contract", "status", "--cwd", tmp, "--dir", accDir, "--json"], {
        encoding: "utf8",
      }),
    );
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.data.exists, true);

    // EPIPE resilience
    const epipe = spawnSync("sh", ["-c", \`"\${process.execPath}" "\${VERIFY_BIN}" --help | head -n 1\`], { encoding: "utf8" });
    assert.equal(epipe.status, 0);
    assert.match(epipe.stdout, /^hivra-verify/);

    // Invalid args exit 2
    for (const badArgs of [
      ["bogus-cmd"],
      ["goal-check"],
      ["partial-check"],
      ["qa-plan", "bogus"],
      ["qa-run"],
      ["receipt-verify"],
      ["receipt-verify", receiptFile, "--hmac-key-env", "bad-var"],
      ["cheat-check"],
      ["contract", "create"],
      ["contract", "create", "--goal", "x", "--risk", "invalid"],
    ]) {
      const res = spawnSync(process.execPath, [VERIFY_BIN, ...badArgs, "--json"], { encoding: "utf8" });
      assert.equal(res.status, 2, \`Expected exit 2 for \${badArgs.join(" ")}\`);
      assert.equal(JSON.parse(res.stdout).ok, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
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

function isVerifiedMediaAsset(rel, bytes) {
  const normalized = String(rel || "").replace(/\\/g, "/");
  const parts = normalized.split("/");
  if (
    !normalized.startsWith("docs/assets/") ||
    parts.some((p) => !p || p === "." || p === "..") ||
    !Buffer.isBuffer(bytes) ||
    bytes.length < 12
  ) {
    return false;
  }
  const lower = normalized.toLowerCase();
  if (lower.endsWith(".gif")) {
    const hdr = bytes.subarray(0, 6).toString("ascii");
    return (hdr === "GIF87a" || hdr === "GIF89a") && bytes.length >= 14 && bytes[bytes.length - 1] === 0x3b;
  }
  if (lower.endsWith(".png")) {
    return (
      bytes.length >= 33 &&
      bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) &&
      bytes.subarray(bytes.length - 12).equals(PNG_IEND_CHUNK)
    );
  }
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) {
    return (
      bytes[0] === 0xff &&
      bytes[1] === 0xd8 &&
      bytes[2] === 0xff &&
      bytes[bytes.length - 2] === 0xff &&
      bytes[bytes.length - 1] === 0xd9
    );
  }
  if (lower.endsWith(".webp")) {
    return (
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
    if (isVerifiedMediaAsset(rel, bytes)) {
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
      const bytes = sanitizeStagedBytes(rel, rawBytes);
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
    if (spec.cliEntryFiles.length > 0) {
      for (const file of resolveCliImportClosure(sourceRoot, spec.cliEntryFiles)) {
        writeStaged(file.rel, readFileSync(file.abs), file.mode);
      }
    }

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
    writeStaged("package.json", Buffer.from(buildStandalonePackageJson(spec), "utf8"), 0o644);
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
