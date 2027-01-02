/** @jest-environment node */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prBloat = require("../scripts/pr-bloat-ratchet.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const slopRatchet = require("../scripts/check-slop-ratchet.cjs");

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  delete env.GIT_PREFIX;
  return env;
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
}

function makeLines(count: number, body = "export const line = 1;"): string {
  return Array.from({ length: count }, (_, idx) => `${body} // ${idx + 1}`).join("\n") + "\n";
}

function makeTempRepo() {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pr-bloat-ratchet-"));
  const env = cleanGitEnv();
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoRoot, env, encoding: "utf8" }).trim();

  git(["init"]);
  git(["config", "user.email", "tests@example.com"]);
  git(["config", "user.name", "PR Bloat Test"]);

  writeFile(path.join(repoRoot, "dashboard/src/lib/grandfathered.ts"), makeLines(510));
  writeFile(
    path.join(repoRoot, "dashboard/src/lib/__tests__/legacy.test.ts"),
    [
      'describe("legacy", () => {',
      '  const a = jest.fn();',
      '  const b = jest.fn();',
      '  it("works", () => { expect(a).toBeDefined(); expect(b).toBeDefined(); });',
      "});",
      "",
    ].join("\n")
  );
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  return {
    repoRoot,
    baseSha,
    git,
    commit(message: string) {
      git(["add", "-A"]);
      git(["commit", "-m", message]);
      return git(["rev-parse", "HEAD"]);
    },
    cleanup() {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    },
  };
}

describe("pr-bloat-ratchet (#1870 Slice 1)", () => {
  test("blocks net line growth on grandfathered >500L files unless hotfix-exempt, allows shrinking", () => {
    const repo = makeTempRepo();
    try {
      const target = path.join(repo.repoRoot, "dashboard/src/lib/grandfathered.ts");
      writeFile(target, makeLines(512));
      const growHead = repo.commit("grow grandfathered file");

      const failed = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: growHead,
      });
      expect(failed.ok).toBe(false);
      expect(failed.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "grandfathered_file_growth",
            file: "dashboard/src/lib/grandfathered.ts",
            allowed: 510,
            actual: 512,
          }),
        ])
      );

      const hotfixPass = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: growHead,
        hotfixExempt: true,
      });
      expect(hotfixPass.ok).toBe(true);

      writeFile(target, makeLines(505));
      const shrinkHead = repo.commit("shrink grandfathered file");
      const shrunk = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: shrinkHead,
      });
      expect(shrunk.ok).toBe(true);
    } finally {
      repo.cleanup();
    }
  });

  test("enforces new-file size caps (<=500 UI/test, <=800 source)", () => {
    const repo = makeTempRepo();
    try {
      writeFile(path.join(repo.repoRoot, "dashboard/src/components/BigPanel.tsx"), makeLines(501));
      writeFile(path.join(repo.repoRoot, "dashboard/src/lib/__tests__/huge.test.ts"), makeLines(501));
      writeFile(path.join(repo.repoRoot, "dashboard/src/lib/giant.ts"), makeLines(801));
      const head = repo.commit("add oversized new files");

      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: head,
      });
      expect(res.ok).toBe(false);
      expect(res.violations.map((v: { file: string; allowed: number }) => [v.file, v.allowed])).toEqual([
        ["dashboard/src/components/BigPanel.tsx", 500],
        ["dashboard/src/lib/__tests__/huge.test.ts", 500],
        ["dashboard/src/lib/giant.ts", 800],
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("enforces anti-mock-spam limits on new UI/API tests, other new tests, and touched grandfathered tests", () => {
    const repo = makeTempRepo();
    try {
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/components/foo/__tests__/Foo.test.tsx"),
        'const spy = jest.spyOn(console, "log");\nexpect(spy).toBeDefined();\n'
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/app/api/foo/__tests__/route.test.ts"),
        'jest.mock("@/lib/db");\nexpect(true).toBe(true);\n'
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/other-ok.test.ts"),
        [
          'const a = jest.fn();',
          'const b = jest.spyOn(Date, "now");',
          'const fake = "jest.mock(\'ignored-string\')";',
          '// jest.fn() ignored comment',
          'expect(a).toBeDefined(); expect(b).toBeDefined(); expect(fake).toBeTruthy();',
        ].join("\n") + "\n"
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/other-too-many.test.ts"),
        "const a = jest.fn(); const b = jest.fn(); const re = /\"/; const c = jest.fn();\n"
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/legacy.test.ts"),
        [
          'describe("legacy", () => {',
          "  const a = jest.fn(); const b = jest.fn(); const c = jest.fn();",
          '  it("works", () => { expect(a).toBeDefined(); expect(b).toBeDefined(); expect(c).toBeDefined(); });',
          "});",
          "",
        ].join("\n")
      );
      const head = repo.commit("mock spam check");

      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: head,
      });
      expect(res.ok).toBe(false);
      const files = res.violations
        .filter((v: { code: string }) => v.code === "mock_spy_spam")
        .map((v: { file: string }) => v.file)
        .sort();
      expect(files).toEqual([
        "dashboard/src/app/api/foo/__tests__/route.test.ts",
        "dashboard/src/components/foo/__tests__/Foo.test.tsx",
        "dashboard/src/lib/__tests__/legacy.test.ts",
        "dashboard/src/lib/__tests__/other-too-many.test.ts",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("bans private readFileSync source-grep tests while exempting compliance/guard scanners and pure tmpdir I/O", () => {
    const repo = makeTempRepo();
    try {
      // Blocked: brittle component CSS/source grep
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/components/foo/__tests__/FooStyle.test.ts"),
        'import fs from "node:fs";\nconst css = fs.readFileSync(path.join(__dirname, "../Foo.module.css"), "utf8");\nexpect(css).toContain("color");\n'
      );
      // Blocked: hybrid tmpdir + repo source grep evasion attempt
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/hybrid-grep.test.ts"),
        'import fs from "node:fs";\nimport os from "node:os";\nconst d = fs.mkdtempSync(os.tmpdir());\nconst s = fs.readFileSync(path.join(__dirname, "../app.ts"), "utf8");\nexpect(d + s).toBeTruthy();\n'
      );
      // Exempt: compliance route-inventory scanner
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/compliance/__tests__/token-geo-surfaces.test.ts"),
        'import fs from "node:fs";\nconst src = fs.readFileSync(path.join(__dirname, "../../route.ts"), "utf8");\nexpect(src).toBeTruthy();\n'
      );
      // Exempt: user-copy-vocabulary scanner
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/__tests__/user-copy-vocabulary.test.ts"),
        'import fs from "node:fs";\nconst src = fs.readFileSync("dashboard/src/app/page.tsx", "utf8");\nexpect(src).toBeTruthy();\n'
      );
      // Exempt: pure tmpdir filesystem I/O test
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/temp-io.test.ts"),
        'import fs from "node:fs";\nimport os from "node:os";\nimport path from "node:path";\nconst dir = fs.mkdtempSync(os.tmpdir());\nconst out = fs.readFileSync(path.join(dir, "result.json"), "utf8");\nexpect(out).toBeTruthy();\n'
      );
      // Exempt: PGlite migration SQL reader
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/schema.pglite.ts"),
        'import fs from "node:fs";\nconst sql = fs.readFileSync(path.join(__dirname, "../../../supabase/migrations/001.sql"), "utf8");\nexpect(sql).toBeTruthy();\n'
      );

      const head = repo.commit("source grep test matrix");
      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: head,
      });
      expect(res.ok).toBe(false);
      const grepViolations = res.violations
        .filter((v: { code: string }) => v.code === "source_grep_test")
        .map((v: { file: string }) => v.file)
        .sort();
      expect(grepViolations).toEqual([
        "dashboard/src/components/foo/__tests__/FooStyle.test.ts",
        "dashboard/src/lib/__tests__/hybrid-grep.test.ts",
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("enforces fast-check PR CI numRuns budget (<= 300)", () => {
    const repo = makeTempRepo();
    try {
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/ok.pbt.test.ts"),
        "fc.assert(fc.property(fc.integer(), () => true), { numRuns: 250 });\n"
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/__tests__/slow.pbt.test.ts"),
        "fc.assert(fc.property(fc.integer(), () => true), { numRuns: 2000 });\n"
      );
      const head = repo.commit("pbt numRuns check");
      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: head,
      });
      expect(res.ok).toBe(false);
      expect(res.violations).toEqual([
        expect.objectContaining({
          code: "pbt_num_runs_cap",
          file: "dashboard/src/lib/__tests__/slow.pbt.test.ts",
          actual: 2000,
          allowed: 300,
        }),
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("check-slop-ratchet expands godFileLines beyond dashboard/src to services and desktop roots", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "slop-extra-roots-"));
    try {
      const dashRoot = path.join(tmpRoot, "dashboard");
      writeFile(path.join(dashRoot, "src/lib/small.ts"), "export const ok = 1;\n");
      writeFile(path.join(tmpRoot, "services/hivra-cli/src/cli.mjs"), makeLines(850));
      writeFile(path.join(tmpRoot, "services/hivra-cli/test/cli.test.mjs"), makeLines(900));
      writeFile(
        path.join(tmpRoot, "apps/desktop/HivraDesktop/src-tauri/src/host_mode.rs"),
        makeLines(820, "fn x() {}")
      );
      const metrics = slopRatchet.scanWorkspace(dashRoot);
      expect(metrics.godFileLines["services/hivra-cli/src/cli.mjs"]).toBe(850);
      expect(metrics.godFileLines["apps/desktop/HivraDesktop/src-tauri/src/host_mode.rs"]).toBe(820);
      expect(metrics.godFileLines["services/hivra-cli/test/cli.test.mjs"]).toBeUndefined();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
