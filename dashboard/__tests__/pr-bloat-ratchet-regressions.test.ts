/** @jest-environment node */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const prBloat = require("../scripts/pr-bloat-ratchet.cjs");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const preflight = require("../scripts/preflight.cjs");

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
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pr-bloat-reg-"));
  const env = cleanGitEnv();
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repoRoot, env, encoding: "utf8" }).trim();

  git(["init"]);
  git(["config", "user.email", "tests@example.com"]);
  git(["config", "user.name", "PR Bloat Regressions"]);

  writeFile(path.join(repoRoot, "dashboard/src/components/SmallPanel.tsx"), makeLines(10));
  writeFile(path.join(repoRoot, "dashboard/src/lib/small-mod.ts"), makeLines(10));
  writeFile(
    path.join(repoRoot, "dashboard/src/lib/__tests__/movable.test.ts"),
    'const f = jest.fn();\nexpect(f).toBeDefined();\n'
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

describe("pr-bloat-ratchet Stage 2 regression guards (#1870)", () => {
  test("lexer handles JSX closing tags, JSX apostrophes, nested templates, control-paren regexes, and postfix ++/--", () => {
    const jsxClosing = 'render(<div>Hi</div>); jest.spyOn(console, "log"); jest.fn();\n';
    expect(prBloat.countMockSpyCalls(jsxClosing, "dashboard/src/components/__tests__/A.test.tsx")).toBe(2);

    const jsxApostrophe = [
      "render(<p>Don't panic</p>);",
      'jest.spyOn(console, "warn");',
      "const fn = jest.fn();",
      "",
    ].join("\n");
    expect(prBloat.countMockSpyCalls(jsxApostrophe, "dashboard/src/components/__tests__/B.test.tsx")).toBe(2);

    const nestedTemplateFalsePos = "const x = `${`jest.fn() jest.fn() jest.fn()`}`;\n";
    expect(prBloat.countMockSpyCalls(nestedTemplateFalsePos, "dashboard/src/lib/__tests__/t.test.ts")).toBe(0);

    const nestedTemplateAfter = [
      'describe("s", () => { const s = `${`in`}`; });',
      'jest.mock("x");',
      "jest.fn();",
      "",
    ].join("\n");
    expect(prBloat.countMockSpyCalls(nestedTemplateAfter, "dashboard/src/lib/__tests__/t.test.ts")).toBe(2);

    const afterControlParen = 'if (true) /\'/.test("a");\njest.mock("x");\n';
    expect(prBloat.countMockSpyCalls(afterControlParen, "dashboard/src/lib/__tests__/r.test.ts")).toBe(1);

    const afterPostfixInc = "const r = count++ / 2; jest.fn(); jest.fn();\n";
    expect(prBloat.countMockSpyCalls(afterPostfixInc, "dashboard/src/lib/__tests__/p.test.ts")).toBe(2);
  });

  test("counts TypeScript generic mocks, bare fs/promises readFile, and numeric-separator/scientific numRuns", () => {
    const genericMocks = [
      "const a = jest.fn<void, []>();",
      "const b = jest.fn<() => Promise<Result<string>>>();",
      'const c = jest.spyOn<typeof obj, "run">(obj, "run");',
      "const d = vi.fn<MyFn>();",
      "",
    ].join("\n");
    expect(prBloat.countMockSpyCalls(genericMocks, "dashboard/src/lib/__tests__/gen.test.ts")).toBe(4);

    const bareReadFile = [
      'import { readFile } from "node:fs/promises";',
      'const src = await readFile("dashboard/src/app/page.tsx", "utf8");',
      "",
    ].join("\n");
    expect(prBloat.countSourceGrepCalls(bareReadFile, "dashboard/src/lib/__tests__/rf.test.ts")).toBe(1);

    const pbt = "fc.assert(fc.property(fc.integer(), () => true), { numRuns: 10_000 });\n";
    expect(prBloat.findMaxPbtNumRuns(pbt, "dashboard/src/lib/__tests__/x.pbt.test.ts")).toBe(10000);
    const pbtSci = "fc.assert(fc.property(fc.integer(), () => true), { numRuns: 1e4 });\n";
    expect(prBloat.findMaxPbtNumRuns(pbtSci, "dashboard/src/lib/__tests__/x.pbt.test.ts")).toBe(10000);
  });

  test("tmpdir exemption ignores relative imports, stays linear on adversarial input, and exempts src/__tests__/*-migration.test.ts", () => {
    const realTmpdirTest = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'import { writeConfig } from "../writer";',
      'const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-"));',
      'const out = fs.readFileSync(path.join(dir, "config.json"), "utf8");',
      "expect(writeConfig).toBeDefined(); expect(out).toBeTruthy();",
      "",
    ].join("\n");
    expect(prBloat.countSourceGrepCalls(realTmpdirTest, "services/hivra-cli/test/cli.test.mjs")).toBe(0);

    // Hybrid tmpdir + repo-source readFileSync MUST still be caught
    const hybridEvasion = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'const dir = fs.mkdtempSync(os.tmpdir());',
      'const target = path.join(__dirname, "../secret.ts");',
      'const src = fs.readFileSync(target, "utf8");',
      "expect(dir + src).toBeTruthy();",
      "",
    ].join("\n");
    expect(prBloat.countSourceGrepCalls(hybridEvasion, "dashboard/src/lib/__tests__/evade.test.ts")).toBe(1);

    // Linear performance on adversarial string (no quadratic backtracking)
    const adversarial = `import fs from "node:fs";\nimport os from "node:os";\nconst d = fs.mkdtempSync(os.tmpdir());\n// "${"src/".repeat(4000)}\nconst out = fs.readFileSync(d + "/a.txt", "utf8");\n`;
    const started = Date.now();
    expect(prBloat.countSourceGrepCalls(adversarial, "dashboard/src/lib/__tests__/perf.test.ts")).toBe(0);
    expect(Date.now() - started).toBeLessThan(1000);

    // Migration & browser-sidecar security scanners exempt; e2e support helper is not a test file
    expect(prBloat.isComplianceOrGuardScannerTest("dashboard/src/__tests__/hivra-rls-migration.test.ts")).toBe(true);
    expect(prBloat.isComplianceOrGuardScannerTest("services/browser-sidecar/tests/dependency-security.test.ts")).toBe(true);
    expect(prBloat.isTestFilePath("dashboard/e2e/helpers/ui-contract.ts")).toBe(false);
    expect(prBloat.isTestFilePath("dashboard/e2e/public.public.spec.ts")).toBe(true);
  });

  test("caps existing <=500L files crossing 500/800L, catches __tests__/fixtures tests, and catches git mv into app/", () => {
    const repo = makeTempRepo();
    try {
      // Existing <=500L UI file growing to 520L -> blocked
      writeFile(path.join(repo.repoRoot, "dashboard/src/components/SmallPanel.tsx"), makeLines(520));
      // Existing <=500L source file growing to 810L -> blocked
      writeFile(path.join(repo.repoRoot, "dashboard/src/lib/small-mod.ts"), makeLines(810));
      // Runnable Jest test hidden inside __tests__/fixtures/ and lib/generated/__tests__/ -> blocked
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/components/foo/__tests__/fixtures/evil.test.tsx"),
        'const s = jest.spyOn(console, "log");\nexpect(s).toBeDefined();\n'
      );
      writeFile(
        path.join(repo.repoRoot, "dashboard/src/lib/generated/__tests__/evil.test.ts"),
        "const a = jest.fn(); const b = jest.fn(); const c = jest.fn();\n"
      );
      // Rename non-UI test with 1 mock into dashboard/src/app/settings/__tests__/ -> blocked (0-mock UI rule)
      fs.mkdirSync(path.join(repo.repoRoot, "dashboard/src/app/settings/__tests__"), { recursive: true });
      repo.git([
        "mv",
        "dashboard/src/lib/__tests__/movable.test.ts",
        "dashboard/src/app/settings/__tests__/movable.test.ts",
      ]);

      const head = repo.commit("regression checks");
      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: repo.baseSha,
        headRef: head,
      });
      expect(res.ok).toBe(false);
      expect(res.violations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "file_line_cap",
            file: "dashboard/src/components/SmallPanel.tsx",
            allowed: 500,
          }),
          expect.objectContaining({
            code: "file_line_cap",
            file: "dashboard/src/lib/small-mod.ts",
            allowed: 800,
          }),
          expect.objectContaining({
            code: "mock_spy_spam",
            file: "dashboard/src/components/foo/__tests__/fixtures/evil.test.tsx",
            allowed: 0,
          }),
          expect.objectContaining({
            code: "mock_spy_spam",
            file: "dashboard/src/lib/generated/__tests__/evil.test.ts",
            allowed: 2,
          }),
          expect.objectContaining({
            code: "mock_spy_spam",
            file: "dashboard/src/app/settings/__tests__/movable.test.ts",
            allowed: 0,
          }),
        ])
      );
    } finally {
      repo.cleanup();
    }
  });

  test("parseCliArgs accepts --base=<ref> and preflight sanitizedGitEnv strips HIVRA_PR_BLOAT_HOTFIX_EXEMPT", () => {
    const parsed = prBloat.parseCliArgs(["--base=origin/canary", "--head=HEAD", "--json"]);
    expect(parsed.base).toBe("origin/canary");
    expect(parsed.head).toBe("HEAD");
    expect(parsed.json).toBe(true);

    const scrubbed = preflight.sanitizedGitEnv({
      PATH: "/usr/bin",
      HIVRA_PR_BLOAT_HOTFIX_EXEMPT: "1",
    });
    expect(scrubbed.HIVRA_PR_BLOAT_HOTFIX_EXEMPT).toBeUndefined();
  });

  test("check-slop-ratchet hotfixExempt waives godFileLines while still blocking other anti-patterns", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const slopRatchet = require("../scripts/check-slop-ratchet.cjs");
    const baseline = {
      useEffect: {},
      rawTimers: {},
      eslintDisable: {},
      tsSuppress: {},
      explicitAny: { "src/lib/big.ts": 0 },
      godFileLines: { "src/lib/big.ts": 850 },
    };
    const currentGodOnly = {
      useEffect: {},
      rawTimers: {},
      eslintDisable: {},
      tsSuppress: {},
      explicitAny: {},
      godFileLines: { "src/lib/big.ts": 855 },
    };
    const evalGod = slopRatchet.evaluateRatchet(baseline, currentGodOnly);
    expect(evalGod.ok).toBe(false);
    expect(evalGod.violations.every((v: { category: string }) => v.category === "godFileLines")).toBe(true);

    const currentWithAny = {
      ...currentGodOnly,
      explicitAny: { "src/lib/big.ts": 1 },
    };
    const evalBoth = slopRatchet.evaluateRatchet(baseline, currentWithAny);
    const nonGod = evalBoth.violations.filter((v: { category: string }) => v.category !== "godFileLines");
    expect(nonGod).toHaveLength(1);
    expect(nonGod[0].category).toBe("explicitAny");
  });
});
