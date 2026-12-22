/** @jest-environment node */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ALLOWLIST,
  analyzeWorkflowYaml,
  checkWorkflowsDirectory,
  formatReport,
} from "../scripts/check-workflow-hygiene.cjs";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const REAL_WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");

describe("L2 workflow-hygiene CI guard (check-workflow-hygiene.cjs)", () => {
  it("passes cleanly on all real repository workflows in .github/workflows", () => {
    const result = checkWorkflowsDirectory(REAL_WORKFLOWS_DIR, ALLOWLIST);
    expect(result.checkedFiles.length).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);
    expect(result.status).toBe("pass");
    expect(formatReport(result)).toMatch(/^PASS workflow-hygiene/);
  });

  it("passes on least-privilege workflows (contents: read, read-all, empty permissions, and comments/strings)", () => {
    const cases = [
      {
        name: "standard-read.yml",
        yaml: `
name: Standard CI
# pull_request_target in a comment must not trigger a false positive
# permissions: write-all in a comment must not trigger a false positive
on:
  pull_request:
    branches: [canary]
  push:
    branches: [canary]
permissions:
  contents: read
  issues: read
  pull-requests: none
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Echo literal strings
        run: |
          echo "pull_request_target"
          echo "permissions: write-all"
          echo "pull-requests: write"
`,
      },
      {
        name: "read-all-and-empty.yml",
        yaml: `
name: Read All
on: [pull_request, workflow_dispatch]
permissions: read-all
jobs:
  locked-down:
    runs-on: ubuntu-latest
    permissions: {}
    steps:
      - run: echo ok
`,
      },
    ];

    for (const c of cases) {
      const res = analyzeWorkflowYaml(c.name, c.yaml, ALLOWLIST);
      expect(res.violations).toEqual([]);
    }
  });

  describe("pull_request_target negative proofs", () => {
    it("blocks mapping, flow array, string, quoted key, case-variant, and YAML 1.1 true: forms", () => {
      const payloads = [
        `
on:
  pull_request_target:
    types: [opened, synchronize]
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
        `
on: [push, pull_request_target]
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
        `
on: pull_request_target
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
        `
"on":
  "pull_request_target": {}
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
        `
true:
  Pull_Request_Target:
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
        `
x-triggers: &t
  pull_request_target:
on:
  <<: *t
  push:
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`,
      ];

      for (const yamlText of payloads) {
        const res = analyzeWorkflowYaml("bad-trigger.yml", yamlText, ALLOWLIST);
        expect(res.violations.some((v) => v.rule === "unallowlisted_pull_request_target")).toBe(
          true
        );
        const hit = res.violations.find((v) => v.rule === "unallowlisted_pull_request_target");
        expect(hit?.fixHint).toContain("pull_request");
        expect(hit?.fixHint).toContain("check-workflow-hygiene.cjs");
      }
    });

    it("permits pull_request_target only when explicitly allowlisted with non-empty rationale", () => {
      const yamlText = `
on:
  pull_request_target:
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`;
      const customAllowlist = {
        pullRequestTarget: {
          "approved.yml": "Security-reviewed base-only workflow.",
        },
        writePermissions: {},
      };
      expect(analyzeWorkflowYaml("approved.yml", yamlText, customAllowlist).violations).toEqual([]);
      expect(
        analyzeWorkflowYaml("other.yml", yamlText, customAllowlist).violations.some(
          (v) => v.rule === "unallowlisted_pull_request_target"
        )
      ).toBe(true);
    });
  });

  describe("permissions negative proofs (top-level & job-level)", () => {
    it("blocks missing top-level permissions even when jobs set permissions", () => {
      const yamlText = `
on: [pull_request]
jobs:
  test:
    runs-on: ubuntu-latest
    permissions:
      contents: read
`;
      const res = analyzeWorkflowYaml("no-top-perms.yml", yamlText, ALLOWLIST);
      expect(res.violations.some((v) => v.rule === "missing_top_level_permissions")).toBe(true);
    });

    it("blocks write-all at both workflow level and job level", () => {
      const topWriteAll = `
on: [push]
permissions: write-all
jobs:
  a:
    runs-on: ubuntu-latest
`;
      const jobWriteAll = `
on: [push]
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
    permissions: write-all
`;
      expect(
        analyzeWorkflowYaml("top-write-all.yml", topWriteAll, ALLOWLIST).violations.some(
          (v) => v.rule === "write_all_permissions" && v.scope === "workflow"
        )
      ).toBe(true);
      expect(
        analyzeWorkflowYaml("job-write-all.yml", jobWriteAll, ALLOWLIST).violations.some(
          (v) => v.rule === "write_all_permissions" && v.scope === "job:a"
        )
      ).toBe(true);
    });

    it("blocks unallowlisted write permissions at top-level, job-level, quoted keys, and via YAML anchors/merge keys", () => {
      const topWrite = `
on: [pull_request]
permissions:
  contents: read
  "pull-requests": write
jobs:
  check:
    runs-on: ubuntu-latest
`;
      const jobWrite = `
on: [pull_request]
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      id-token: write
`;
      const mergeKeyWrite = `
x-perms: &p
  packages: write
on: [pull_request]
permissions:
  <<: *p
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
`;

      const r1 = analyzeWorkflowYaml("pr-ready.yml", topWrite, ALLOWLIST);
      expect(r1.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "unallowlisted_write_permission",
            scope: "workflow",
          }),
        ])
      );

      const r2 = analyzeWorkflowYaml("deploy.yml", jobWrite, ALLOWLIST);
      expect(r2.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "unallowlisted_write_permission",
            scope: "job:deploy",
          }),
        ])
      );

      const r3 = analyzeWorkflowYaml("anchored.yml", mergeKeyWrite, ALLOWLIST);
      expect(r3.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            rule: "unallowlisted_write_permission",
            scope: "workflow",
          }),
        ])
      );
    });

    it("enforces allowlist scoping strictly by filename and job ID", () => {
      // agent-overlay-image.yml allows packages: write ONLY on job:build-and-publish
      const wrongJob = `
on: [push]
permissions:
  contents: read
jobs:
  other-job:
    runs-on: ubuntu-latest
    permissions:
      packages: write
`;
      const res = analyzeWorkflowYaml("agent-overlay-image.yml", wrongJob, ALLOWLIST);
      expect(res.violations.some((v) => v.rule === "unallowlisted_write_permission")).toBe(true);
    });

    it("fails closed on duplicate keys, multi-document streams, and invalid permission values", () => {
      const dupKeys = `
on: [push]
permissions:
  contents: write
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
`;
      const multiDoc = `
on: [push]
permissions:
  contents: read
jobs:
  a:
    runs-on: ubuntu-latest
---
on: [pull_request_target]
`;
      const invalidLevel = `
on: [push]
permissions:
  contents: admin
jobs:
  a:
    runs-on: ubuntu-latest
`;
      expect(
        analyzeWorkflowYaml("dup.yml", dupKeys, ALLOWLIST).violations.some(
          (v) => v.rule === "yaml_parse_error"
        )
      ).toBe(true);
      expect(
        analyzeWorkflowYaml("multi.yml", multiDoc, ALLOWLIST).violations.some(
          (v) => v.rule === "yaml_parse_error"
        )
      ).toBe(true);
      expect(
        analyzeWorkflowYaml("bad-level.yml", invalidLevel, ALLOWLIST).violations.some(
          (v) => v.rule === "invalid_permission_value"
        )
      ).toBe(true);
    });
  });

  describe("filesystem safety (symlinks and .yaml extension)", () => {
    it("scans .yaml files and rejects symlinks in .github/workflows", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-wf-hygiene-"));
      try {
        const target = path.join(tmpDir, "outside.txt");
        fs.writeFileSync(
          target,
          "on: [push]\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n"
        );
        const wfDir = path.join(tmpDir, "workflows");
        fs.mkdirSync(wfDir);
        fs.writeFileSync(
          path.join(wfDir, "bad.yaml"),
          "on: [pull_request_target]\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n"
        );
        fs.symlinkSync(target, path.join(wfDir, "linked.yml"));

        const res = checkWorkflowsDirectory(wfDir, ALLOWLIST, { checkStaleAllowlist: false });
        expect(res.status).toBe("fail");
        expect(res.violations.some((v) => v.file === "bad.yaml" && v.rule === "unallowlisted_pull_request_target")).toBe(true);
        expect(res.violations.some((v) => v.file === "linked.yml" && v.rule === "symlink_workflow")).toBe(true);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it("fails closed without throwing on nested mapping values inside permissions (including __proto__)", () => {
      const nestedPerm = `
on: [push]
permissions:
  contents:
    nested: read
  __proto__:
    packages: write
jobs:
  a:
    runs-on: ubuntu-latest
`;
      const res = analyzeWorkflowYaml("nested-perm.yml", nestedPerm, ALLOWLIST);
      expect(res.violations.length).toBeGreaterThanOrEqual(2);
      expect(res.violations.every((v) => v.rule === "invalid_permission_value")).toBe(true);
    });

    it("fails closed on exponential YAML alias expansion (Billion Laughs DoS) without hanging", () => {
      const lines = [
        "on: [push]",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  a:",
        "    runs-on: ubuntu-latest",
        "x0: &x0 [1, 1, 1, 1]",
      ];
      for (let i = 1; i <= 15; i += 1) {
        lines.push(`x${i}: &x${i} [*x${i - 1}, *x${i - 1}, *x${i - 1}, *x${i - 1}]`);
      }
      const started = Date.now();
      const res = analyzeWorkflowYaml("billion-laughs.yml", lines.join("\n"), ALLOWLIST);
      const elapsedMs = Date.now() - started;
      expect(elapsedMs).toBeLessThan(2000);
      expect(res.violations.some((v) => v.rule === "yaml_parse_error")).toBe(true);
    });

    it("fails closed on stale allowlist entries when a workflow or write scope is removed", () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hivra-wf-stale-"));
      try {
        fs.writeFileSync(
          path.join(tmpDir, "ci.yml"),
          "on: [push]\npermissions:\n  contents: read\njobs:\n  a:\n    runs-on: ubuntu-latest\n"
        );
        const staleAllowlist = {
          pullRequestTarget: { "removed.yml": "Old rationale." },
          writePermissions: {
            "ci.yml": {
              workflow: { packages: "No longer needed." },
            },
          },
        };
        const res = checkWorkflowsDirectory(tmpDir, staleAllowlist, { checkStaleAllowlist: true });
        expect(res.status).toBe("fail");
        expect(res.violations.filter((v) => v.rule === "stale_allowlist_entry")).toHaveLength(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
