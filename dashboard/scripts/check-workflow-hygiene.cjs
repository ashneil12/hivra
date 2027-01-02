#!/usr/bin/env node
"use strict";

/**
 * L2 CI & Preflight Guard: GitHub Actions Workflow Hygiene
 *
 * Prevents two recurring workflow security/reliability failures across
 * `.github/workflows/*.{yml,yaml}`:
 *   1. Unallowlisted `pull_request_target` triggers (untrusted PR head /
 *      base-context confusion and public-repo startup_failure).
 *   2. Missing top-level `permissions`, `permissions: write-all`, or any
 *      unallowlisted `*: write` permission (at workflow or job level).
 *
 * Historical evidence: ashneil12/hivra#1345 (agentes task #542, run #51145964287).
 *
 * Usage:
 *   node dashboard/scripts/check-workflow-hygiene.cjs [--root <repo>] [--dir <workflows-dir>] [--json]
 */

const fs = require("node:fs");
const path = require("node:path");

let yaml;
try {
  yaml = require("js-yaml");
} catch {
  console.error(
    "ERROR: check-workflow-hygiene requires 'js-yaml' from dashboard/node_modules. " +
      "Run 'cd dashboard && npm ci' first."
  );
  process.exit(1);
}

const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..", "..");
const MAX_MERGE_DEPTH = 32;
const MAX_EXPANDED_NODES = 100_000;
const SAFE_READ_LEVELS = new Set(["read", "none"]);

/**
 * Explicitly scoped, rationale-backed allowlists.
 *
 * - `pullRequestTarget`: maps workflow filename -> rationale string.
 *   Intentionally empty by default: `pull_request_target` is forbidden unless
 *   security-reviewed and documented here.
 * - `writePermissions`: maps workflow filename -> scope ("workflow" or
 *   "job:<jobId>") -> permission name -> rationale string.
 */
const ALLOWLIST = Object.freeze({
  pullRequestTarget: Object.freeze({}),
  writePermissions: Object.freeze({
    "agent-overlay-image.yml": Object.freeze({
      "job:build-and-publish": Object.freeze({
        packages: "Publishes the agent-overlay container image to GHCR.",
      }),
    }),
    "browser-sidecar.yml": Object.freeze({
      "job:publish": Object.freeze({
        packages: "Publishes the browser-sidecar container image to GHCR.",
      }),
    }),
    "desktop-release.yml": Object.freeze({
      workflow: Object.freeze({
        contents:
          "Creates GitHub Releases and uploads Windows/Linux desktop installers and updater manifests.",
      }),
    }),
    "release-hivra-cli.yml": Object.freeze({
      "job:publish-github-release": Object.freeze({
        contents:
          "Publishes tag-triggered signed @hivra/cli GitHub Releases and updates the rolling cli-latest pointer (make_latest=false) from tag-protected cli-release environment.",
      }),
    }),
    "security-cve-scan.yml": Object.freeze({
      "job:scheduled-alert": Object.freeze({
        issues:
          "Opens or updates scheduled CVE alert issues when vulnerabilities are detected.",
      }),
    }),
    "self-host-image.yml": Object.freeze({
      workflow: Object.freeze({
        packages:
          "Publishes the self-host Docker image to GHCR on main pushes, tags, and workflow_dispatch.",
      }),
    }),
    "skill-release.yml": Object.freeze({
      "job:package-and-release": Object.freeze({
        contents:
          "Creates versioned GitHub Releases and uploads public skill ZIP bundles and SHA256SUMS on manual workflow_dispatch.",
      }),
    }),
  }),
});

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Expand YAML 1.1 merge keys (`<<`) on parsed objects so anchored triggers or
 * permissions cannot bypass inspection. Explicit keys take precedence over
 * merged keys per YAML 1.1 merge-key semantics.
 */
function expandMergeKeys(value, ancestors = new Set(), depth = 0, state = { nodes: 0 }) {
  if (depth > MAX_MERGE_DEPTH) {
    throw new Error("YAML nesting/merge depth exceeded safety limit.");
  }
  state.nodes += 1;
  if (state.nodes > MAX_EXPANDED_NODES) {
    throw new Error("YAML alias expansion exceeded safety limit.");
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) {
      throw new Error("Circular YAML alias detected.");
    }
    ancestors.add(value);
    const out = value.map((item) => expandMergeKeys(item, ancestors, depth + 1, state));
    ancestors.delete(value);
    return out;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (ancestors.has(value)) {
    throw new Error("Circular YAML alias detected.");
  }
  ancestors.add(value);

  const merged = Object.create(null);
  if (Object.prototype.hasOwnProperty.call(value, "<<")) {
    const mergeSource = value["<<"];
    const sources = Array.isArray(mergeSource) ? mergeSource : [mergeSource];
    for (const src of sources) {
      const expandedSrc = expandMergeKeys(src, ancestors, depth + 1, state);
      if (!isPlainObject(expandedSrc)) {
        ancestors.delete(value);
        throw new Error("YAML merge key '<<' must reference a mapping or sequence of mappings.");
      }
      for (const [k, v] of Object.entries(expandedSrc)) {
        if (!Object.prototype.hasOwnProperty.call(merged, k)) {
          merged[k] = v;
        }
      }
    }
  }

  for (const [k, v] of Object.entries(value)) {
    if (k === "<<") continue;
    merged[k] = expandMergeKeys(v, ancestors, depth + 1, state);
  }

  ancestors.delete(value);
  return merged;
}

function findMatchingKeys(obj, predicate) {
  const matches = [];
  for (const key of Object.keys(obj)) {
    if (predicate(key)) {
      matches.push(key);
    }
  }
  return matches;
}

function getAllowlistRationale(allowlistMap, ...keys) {
  let cursor = allowlistMap;
  for (const key of keys) {
    if (!isPlainObject(cursor) || !Object.prototype.hasOwnProperty.call(cursor, key)) {
      return null;
    }
    cursor = cursor[key];
  }
  return typeof cursor === "string" && cursor.trim().length > 0 ? cursor.trim() : null;
}

/**
 * Extract all workflow trigger names from `on` (or YAML 1.1 `true`) keys.
 */
function extractTriggers(doc, filename, violations) {
  const triggerKeys = findMatchingKeys(doc, (k) => {
    const lower = k.toLowerCase();
    return lower === "on" || lower === "true";
  });

  if (triggerKeys.length === 0) {
    violations.push({
      file: filename,
      scope: "workflow",
      rule: "missing_triggers",
      message: "Workflow is missing a top-level 'on' trigger definition.",
      fixHint: "Add an explicit top-level 'on:' block (e.g., pull_request, push, workflow_dispatch).",
    });
    return [];
  }

  const triggers = [];
  for (const key of triggerKeys) {
    const raw = doc[key];
    if (typeof raw === "string") {
      const name = raw.trim().toLowerCase();
      if (!name) {
        violations.push({
          file: filename,
          scope: "workflow",
          rule: "invalid_triggers",
          message: `Top-level '${key}' trigger value is an empty string.`,
          fixHint: "Specify explicit GitHub Actions trigger names under 'on:'.",
        });
      } else {
        triggers.push(name);
      }
    } else if (Array.isArray(raw)) {
      if (raw.length === 0) {
        violations.push({
          file: filename,
          scope: "workflow",
          rule: "invalid_triggers",
          message: `Top-level '${key}' trigger list is empty.`,
          fixHint: "Specify at least one explicit trigger under 'on:'.",
        });
      }
      for (const item of raw) {
        if (typeof item === "string" && item.trim().length > 0) {
          triggers.push(item.trim().toLowerCase());
        } else {
          violations.push({
            file: filename,
            scope: "workflow",
            rule: "invalid_triggers",
            message: `Top-level '${key}' trigger list contains a non-string entry.`,
            fixHint: "Use string event names in the 'on:' trigger list.",
          });
        }
      }
    } else if (isPlainObject(raw)) {
      const eventNames = Object.keys(raw);
      if (eventNames.length === 0) {
        violations.push({
          file: filename,
          scope: "workflow",
          rule: "invalid_triggers",
          message: `Top-level '${key}' trigger mapping is empty.`,
          fixHint: "Specify at least one explicit trigger under 'on:'.",
        });
      }
      for (const eventName of eventNames) {
        triggers.push(eventName.trim().toLowerCase());
      }
    } else {
      violations.push({
        file: filename,
        scope: "workflow",
        rule: "invalid_triggers",
        message: `Top-level '${key}' trigger block has an unsupported value type.`,
        fixHint: "Define 'on:' as an event name, list of event names, or event mapping.",
      });
    }
  }
  return triggers;
}

/**
 * Inspect a workflow-level or job-level `permissions` value.
 */
function inspectPermissionsValue(
  rawPerms,
  scope,
  filename,
  allowlist,
  violations,
  matchedAllowlist = null
) {
  if (typeof rawPerms === "string") {
    const normalized = rawPerms.trim().toLowerCase();
    if (normalized === "read-all") {
      return;
    }
    if (normalized === "write-all") {
      violations.push({
        file: filename,
        scope,
        rule: "write_all_permissions",
        message: `${scope} sets 'permissions: write-all', which grants unrestricted write access.`,
        fixHint:
          "Replace 'permissions: write-all' with least-privilege top-level 'permissions: { contents: read }' and grant only the exact job-level scope needed.",
      });
      return;
    }
    violations.push({
      file: filename,
      scope,
      rule: "invalid_permissions",
      message: `${scope} has an unrecognized string permissions value '${rawPerms}'.`,
      fixHint:
        "Use 'permissions: { contents: read }', 'permissions: {}', or 'permissions: read-all'.",
    });
    return;
  }

  if (!isPlainObject(rawPerms)) {
    violations.push({
      file: filename,
      scope,
      rule: "invalid_permissions",
      message: `${scope} 'permissions' must be a mapping or 'read-all' (got ${rawPerms === null ? "null" : Array.isArray(rawPerms) ? "array" : typeof rawPerms}).`,
      fixHint:
        "Set explicit least-privilege permissions, e.g. 'permissions:\\n  contents: read' or 'permissions: {}'.",
    });
    return;
  }

  for (const [rawPermName, rawLevel] of Object.entries(rawPerms)) {
    const permName = rawPermName.trim().toLowerCase();
    if (typeof rawLevel !== "string") {
      const levelDesc =
        rawLevel === null
          ? "null"
          : Array.isArray(rawLevel)
            ? "array"
            : typeof rawLevel === "object"
              ? "object"
              : String(rawLevel);
      violations.push({
        file: filename,
        scope,
        rule: "invalid_permission_value",
        message: `${scope} permission '${rawPermName}' has non-string level (${levelDesc}).`,
        fixHint: `Set '${rawPermName}' to 'read' or 'none' (or a documented allowlisted 'write').`,
      });
      continue;
    }

    const level = rawLevel.trim().toLowerCase();
    if (SAFE_READ_LEVELS.has(level)) {
      continue;
    }

    if (level === "write") {
      const rationale = getAllowlistRationale(
        allowlist.writePermissions,
        filename,
        scope,
        permName
      );
      if (!rationale) {
        violations.push({
          file: filename,
          scope,
          rule: "unallowlisted_write_permission",
          message: `${scope} grants unallowlisted write permission '${permName}: write'.`,
          fixHint:
            `Remove '${permName}: write' (downgrade to 'read' or 'none'), or scope it to the single job that requires it and document a rationale in ALLOWLIST.writePermissions in dashboard/scripts/check-workflow-hygiene.cjs.`,
        });
      } else if (matchedAllowlist) {
        matchedAllowlist.writePermissions.add(`${filename}\0${scope}\0${permName}`);
      }
      continue;
    }

    violations.push({
      file: filename,
      scope,
      rule: "invalid_permission_value",
      message: `${scope} permission '${rawPermName}' has unrecognized level '${rawLevel}'.`,
      fixHint: `Use 'read' or 'none' for '${rawPermName}'.`,
    });
  }
}

/**
 * @typedef {{
 *   pullRequestTarget?: Record<string, string>;
 *   writePermissions?: Record<string, Record<string, Record<string, string>>>;
 * }} WorkflowHygieneAllowlist
 */

/**
 * Parse and validate a single GitHub Actions workflow YAML document.
 *
 * @param {string} filename
 * @param {string} yamlText
 * @param {WorkflowHygieneAllowlist} [allowlist]
 * @param {{ pullRequestTarget: Set<string>; writePermissions: Set<string> } | null} [matchedAllowlist]
 */
function analyzeWorkflowYaml(filename, yamlText, allowlist = ALLOWLIST, matchedAllowlist = null) {
  const violations = [];
  let parsed;
  try {
    // CORE_SCHEMA parses YAML 1.2 primitives safely without arbitrary JS tags,
    // and rejects duplicate keys and multi-document streams by default.
    parsed = yaml.load(yamlText, { filename, schema: yaml.CORE_SCHEMA });
    parsed = expandMergeKeys(parsed);
  } catch (err) {
    violations.push({
      file: filename,
      scope: "workflow",
      rule: "yaml_parse_error",
      message: `Failed to parse workflow YAML: ${err instanceof Error ? err.message : String(err)}`,
      fixHint:
        "Fix invalid YAML syntax, duplicate mapping keys, circular aliases, excessive alias expansion, or multi-document streams.",
    });
    return { filename, triggers: [], violations };
  }

  if (!isPlainObject(parsed)) {
    violations.push({
      file: filename,
      scope: "workflow",
      rule: "invalid_workflow_document",
      message: "Workflow YAML root must be a mapping object.",
      fixHint: "Ensure the workflow file defines top-level keys ('on:', 'permissions:', 'jobs:').",
    });
    return { filename, triggers: [], violations };
  }

  // 1. Triggers (`pull_request_target` check)
  const triggers = extractTriggers(parsed, filename, violations);
  if (triggers.includes("pull_request_target")) {
    const rationale = getAllowlistRationale(allowlist.pullRequestTarget, filename);
    if (!rationale) {
      violations.push({
        file: filename,
        scope: "workflow",
        rule: "unallowlisted_pull_request_target",
        message: "Workflow uses unallowlisted 'pull_request_target' trigger.",
        fixHint:
          "Replace 'pull_request_target' with 'pull_request' (never run untrusted PR workflows in privileged base context). Only if strictly required and security-reviewed, add a rationale in ALLOWLIST.pullRequestTarget in dashboard/scripts/check-workflow-hygiene.cjs.",
      });
    } else if (matchedAllowlist) {
      matchedAllowlist.pullRequestTarget.add(filename);
    }
  }

  // 2. Top-level `permissions` block (required to prevent implicit default write)
  const topPermKeys = findMatchingKeys(parsed, (k) => k.toLowerCase() === "permissions");
  if (topPermKeys.length === 0) {
    violations.push({
      file: filename,
      scope: "workflow",
      rule: "missing_top_level_permissions",
      message:
        "Workflow omits a top-level 'permissions' block (falls back to repository default token permissions).",
      fixHint:
        "Add an explicit top-level 'permissions:\\n  contents: read' (or 'permissions: {}') block to enforce least privilege.",
    });
  } else {
    for (const permKey of topPermKeys) {
      inspectPermissionsValue(
        parsed[permKey],
        "workflow",
        filename,
        allowlist,
        violations,
        matchedAllowlist
      );
    }
  }

  // 3. Job-level `permissions` blocks
  const jobKeys = findMatchingKeys(parsed, (k) => k.toLowerCase() === "jobs");
  for (const jobRootKey of jobKeys) {
    const jobsObj = parsed[jobRootKey];
    if (!isPlainObject(jobsObj)) {
      violations.push({
        file: filename,
        scope: "workflow",
        rule: "invalid_jobs",
        message: `Top-level '${jobRootKey}' must be a mapping of job definitions.`,
        fixHint: "Define 'jobs:' as a mapping of job IDs to job objects.",
      });
      continue;
    }

    for (const [jobId, jobBody] of Object.entries(jobsObj)) {
      if (!isPlainObject(jobBody)) {
        violations.push({
          file: filename,
          scope: `job:${jobId}`,
          rule: "invalid_job_definition",
          message: `Job '${jobId}' definition must be a mapping object.`,
          fixHint: `Ensure 'jobs.${jobId}' is a valid job object.`,
        });
        continue;
      }

      const jobPermKeys = findMatchingKeys(jobBody, (k) => k.toLowerCase() === "permissions");
      for (const permKey of jobPermKeys) {
        inspectPermissionsValue(
          jobBody[permKey],
          `job:${jobId}`,
          filename,
          allowlist,
          violations,
          matchedAllowlist
        );
      }
    }
  }

  return { filename, triggers, violations };
}

function findStaleAllowlistViolations(allowlist, matchedAllowlist) {
  const stale = [];
  for (const filename of Object.keys(allowlist.pullRequestTarget || {})) {
    if (!matchedAllowlist.pullRequestTarget.has(filename)) {
      stale.push({
        file: filename,
        scope: "workflow",
        rule: "stale_allowlist_entry",
        message: `Stale ALLOWLIST.pullRequestTarget entry for '${filename}' (workflow no longer uses pull_request_target or was removed).`,
        fixHint: `Remove '${filename}' from ALLOWLIST.pullRequestTarget in dashboard/scripts/check-workflow-hygiene.cjs.`,
      });
    }
  }
  for (const [filename, scopes] of Object.entries(allowlist.writePermissions || {})) {
    if (!isPlainObject(scopes)) continue;
    for (const [scope, perms] of Object.entries(scopes)) {
      if (!isPlainObject(perms)) continue;
      for (const permName of Object.keys(perms)) {
        const key = `${filename}\0${scope}\0${permName}`;
        if (!matchedAllowlist.writePermissions.has(key)) {
          stale.push({
            file: filename,
            scope,
            rule: "stale_allowlist_entry",
            message: `Stale ALLOWLIST.writePermissions entry '${permName}: write' for '${filename}' (${scope}) is no longer used.`,
            fixHint: `Remove the unused '${permName}' allowlist entry for '${filename}' (${scope}) from dashboard/scripts/check-workflow-hygiene.cjs.`,
          });
        }
      }
    }
  }
  return stale;
}

/**
 * Scan all `.yml` / `.yaml` files in a `.github/workflows` directory.
 *
 * @param {string} workflowsDir
 * @param {WorkflowHygieneAllowlist} [allowlist]
 * @param {{ checkStaleAllowlist?: boolean }} [options]
 */
function checkWorkflowsDirectory(workflowsDir, allowlist = ALLOWLIST, options = {}) {
  const checkStaleAllowlist = options.checkStaleAllowlist !== false;
  const violations = [];
  const checkedFiles = [];
  const matchedAllowlist = {
    pullRequestTarget: new Set(),
    writePermissions: new Set(),
  };

  if (!fs.existsSync(workflowsDir)) {
    violations.push({
      file: workflowsDir,
      scope: "directory",
      rule: "missing_workflows_dir",
      message: `Workflows directory not found: ${workflowsDir}`,
      fixHint: "Pass a valid --root <repo> or --dir <workflows-dir> containing .github/workflows.",
    });
    return { status: "fail", workflowsDir, checkedFiles, violations };
  }

  const resolvedDir = fs.realpathSync(workflowsDir);
  const entries = fs
    .readdirSync(workflowsDir)
    .filter((entry) => /\.ya?ml$/i.test(entry))
    .sort();

  for (const entry of entries) {
    const fullPath = path.join(workflowsDir, entry);
    const lstat = fs.lstatSync(fullPath);

    if (lstat.isSymbolicLink()) {
      violations.push({
        file: entry,
        scope: "workflow",
        rule: "symlink_workflow",
        message: `Workflow '${entry}' is a symbolic link, which is disallowed in .github/workflows/.`,
        fixHint: "Replace the symlink with a regular workflow YAML file inside .github/workflows/.",
      });
      checkedFiles.push(entry);
      continue;
    }

    if (!lstat.isFile()) {
      violations.push({
        file: entry,
        scope: "workflow",
        rule: "non_file_workflow",
        message: `Workflow entry '${entry}' is not a regular file.`,
        fixHint: "Remove non-file entries ending in .yml/.yaml from .github/workflows/.",
      });
      checkedFiles.push(entry);
      continue;
    }

    const realFile = fs.realpathSync(fullPath);
    if (!realFile.startsWith(resolvedDir + path.sep)) {
      violations.push({
        file: entry,
        scope: "workflow",
        rule: "path_escape_workflow",
        message: `Workflow '${entry}' resolves outside ${workflowsDir}.`,
        fixHint: "Keep workflow files strictly inside .github/workflows/.",
      });
      checkedFiles.push(entry);
      continue;
    }

    checkedFiles.push(entry);
    const raw = fs.readFileSync(fullPath, "utf8");
    const analysis = analyzeWorkflowYaml(entry, raw, allowlist, matchedAllowlist);
    violations.push(...analysis.violations);
  }

  if (checkStaleAllowlist) {
    violations.push(...findStaleAllowlistViolations(allowlist, matchedAllowlist));
  }

  return {
    status: violations.length === 0 ? "pass" : "fail",
    workflowsDir,
    checkedFiles,
    violations,
  };
}

function formatReport(result) {
  if (result.status === "pass") {
    return `PASS workflow-hygiene (${result.checkedFiles.length} workflow files checked, 0 violations).`;
  }
  const lines = [
    `FAIL workflow-hygiene (${result.violations.length} violation(s) across ${result.checkedFiles.length} workflow files):`,
  ];
  for (const v of result.violations) {
    lines.push(`  - [${v.rule}] .github/workflows/${v.file} (${v.scope}): ${v.message}`);
    lines.push(`    Fix: ${v.fixHint}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    dir: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--root") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --root <repo-path>.");
      }
      opts.root = path.resolve(next);
      i += 1;
    } else if (arg === "--dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("Missing value for --dir <workflows-dir>.");
      }
      opts.dir = path.resolve(next);
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      "Usage: node dashboard/scripts/check-workflow-hygiene.cjs [--root <repo>] [--dir <workflows-dir>] [--json]"
    );
    return 0;
  }
  const workflowsDir = opts.dir || path.join(opts.root, ".github", "workflows");
  const result = checkWorkflowsDirectory(workflowsDir, ALLOWLIST);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.status === "pass") {
    console.log(formatReport(result));
  } else {
    console.error(formatReport(result));
  }
  return result.status === "pass" ? 0 : 1;
}

if (require.main === module) {
  try {
    process.exit(main());
  } catch (err) {
    console.error(`workflow-hygiene error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = {
  ALLOWLIST,
  analyzeWorkflowYaml,
  checkWorkflowsDirectory,
  expandMergeKeys,
  extractTriggers,
  formatReport,
  inspectPermissionsValue,
  main,
  parseArgs,
};
