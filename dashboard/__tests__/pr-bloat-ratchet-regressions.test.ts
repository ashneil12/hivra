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

  test("Pass 3: lexer handles JSX backtick, JSX quote wrapping expr, regex with quotes/backticks, JSX slash exprs, and linear unclosed /[", () => {
    expect(
      prBloat.countMockSpyCalls(
        'export const el = <span>a`</span>;\njest.mock("x"); jest.fn(); jest.spyOn(console, "log");\n',
        "dashboard/src/components/__tests__/A.test.tsx"
      )
    ).toBe(3);
    expect(
      prBloat.countMockSpyCalls(
        'export const el = <div>" {jest.fn()} {jest.spyOn(console, "log")} "</div>;\n',
        "dashboard/src/components/__tests__/A.test.tsx"
      )
    ).toBe(2);
    expect(
      prBloat.countMockSpyCalls(
        "if (ok) { run(); }\n/can't/.test(x) && jest.fn();\n",
        "dashboard/src/lib/__tests__/x.test.ts"
      )
    ).toBe(1);
    expect(
      prBloat.countMockSpyCalls(
        "const ok = len > /'/.exec(s)!.length && jest.fn();\n",
        "dashboard/src/lib/__tests__/x.test.ts"
      )
    ).toBe(1);
    expect(
      prBloat.countMockSpyCalls(
        "function setup() {}\n/`/.test(input);\nconst a = jest.fn();\nconst b = jest.fn();\nconst c = jest.fn();\n",
        "dashboard/src/lib/__tests__/x.test.ts"
      )
    ).toBe(3);
    expect(
      prBloat.countMockSpyCalls(
        "render(<>/a {jest.fn()} </>);\n",
        "dashboard/src/components/__tests__/A.test.tsx"
      )
    ).toBe(1);
    expect(
      prBloat.countMockSpyCalls(
        '<div data-x="1">/{jest.fn()} {jest.spyOn(console, "log")}/</div>\n',
        "dashboard/src/components/__tests__/A.test.tsx"
      )
    ).toBe(2);

    const t0 = Date.now();
    prBloat.stripJsCommentsAndStrings("+/[" .repeat(10000), "a.ts");
    prBloat.stripJsCommentsAndStrings("const x = " + "/[".repeat(8000) + ";", "a.ts");
    expect(Date.now() - t0).toBeLessThan(250);
  });

  test("Pass 3: counts multi-line jest.fn, TS inline-object & >240-char generics, bracket/destructured mocks, and hex/octal/binary numRuns", () => {
    const mocks = [
      "const a = jest\n  .fn()\n  .mockResolvedValue(1);",
      "const b = jest.fn<() => { a: number; b: string }>();",
      "const c = jest.fn<{ id: string; ok: boolean }, [string]>();",
      "const d = jest.fn<() => Promise<{ ok: boolean; err?: string }>>();",
      `const e = jest.fn<{\n${"  field: string;\n".repeat(25)}}>();`,
      'const f = jest["fn"]();',
      'const { spyOn } = jest; spyOn(console, "log");',
      "",
    ].join("\n");
    expect(prBloat.countMockSpyCalls(mocks, "dashboard/src/lib/__tests__/m.test.ts")).toBe(7);

    expect(
      prBloat.findMaxPbtNumRuns("fc.assert(p, { numRuns: 0x3e8 });", "dashboard/src/lib/__tests__/p.pbt.test.ts")
    ).toBe(1000);
    expect(
      prBloat.findMaxPbtNumRuns("fc.assert(p, { numRuns: 0o1750 });", "dashboard/src/lib/__tests__/p.pbt.test.ts")
    ).toBe(1000);
  });

  test("Pass 3: tmpdir .css reads pass cleanly while multi-line/typed path.join and namespace fs reads are caught, plus git mv from fixtures/ capped", () => {
    const pureTmpCss = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      'const dirPath = fs.mkdtempSync(os.tmpdir());',
      'const css = fs.readFileSync(path.join(dirPath, "assets/site.css"), "utf8");',
      "expect(css).toBeTruthy();",
      "",
    ].join("\n");
    expect(
      prBloat.countSourceGrepCalls(pureTmpCss, "dashboard/src/lib/design/__tests__/release-export-boundary.test.ts")
    ).toBe(0);

    const multilineTarget = [
      'import fs from "node:fs";',
      'import os from "node:os";',
      'import path from "node:path";',
      "const dir = fs.mkdtempSync(os.tmpdir());",
      "const target: string = path.join(",
      "  __dirname,",
      '  "../../src/app/api/foo/route.ts"',
      ");",
      'const s = fs.readFileSync(target, "utf8");',
      "expect(dir + s).toBeTruthy();",
      "",
    ].join("\n");
    expect(prBloat.countSourceGrepCalls(multilineTarget, "dashboard/src/lib/__tests__/ml.test.ts")).toBe(1);

    const nsFs = [
      'import * as nodeFs from "node:fs";',
      'const s = nodeFs.readFileSync("dashboard/src/app/page.tsx", "utf8");',
      "expect(s).toBeTruthy();",
      "",
    ].join("\n");
    expect(prBloat.countSourceGrepCalls(nsFs, "dashboard/src/lib/__tests__/ns.test.ts")).toBe(1);

    // git mv from non-line-capped fixtures/ into live src/components/ MUST enforce 500L new-file cap
    const repo = makeTempRepo();
    try {
      writeFile(path.join(repo.repoRoot, "dashboard/src/fixtures/big.ts"), makeLines(650));
      const withFixture = repo.commit("add fixture");
      repo.git(["mv", "dashboard/src/fixtures/big.ts", "dashboard/src/components/NewHuge.tsx"]);
      const movedHead = repo.commit("move fixture into live UI");
      const res = prBloat.analyzePrBloatDiff({
        repoRoot: repo.repoRoot,
        baseRef: withFixture,
        headRef: movedHead,
      });
      expect(res.ok).toBe(false);
      expect(res.violations).toEqual([
        expect.objectContaining({
          code: "new_file_line_cap",
          file: "dashboard/src/components/NewHuge.tsx",
          actual: 650,
          allowed: 500,
        }),
      ]);
    } finally {
      repo.cleanup();
    }
  });

  test("Pass 3 Stage 1 hardening: zero ReDoS on typed var, $-idents, TSX edge cases, fs promises aliases, and quoted numRuns", () => {
    const t0 = Date.now();
    const redosSrc = `import { readFileSync } from "node:fs";\nimport { tmpdir } from "node:os";\nconst d = tmpdir();\nconst p:${" ".repeat(6000)}\n;\nreadFileSync(p, "utf8");\n`;
    expect(prBloat.countSourceGrepCalls(redosSrc, "a.test.ts")).toBe(0);
    expect(Date.now() - t0).toBeLessThan(200);

    const t1 = Date.now();
    prBloat.stripJsCommentsAndStrings("}/[".repeat(6000) + "\\\n", "a.ts");
    expect(Date.now() - t1).toBeLessThan(200);

    expect(prBloat.countMockSpyCalls('const { fn: $fn } = jest; $fn(); const f = jest[`fn`](); const g = jest.fn?.();', "a.test.ts")).toBe(3);
    expect(prBloat.countMockSpyCalls("const { fn } = jest; jest.\n  fn(); class C { fn() {} }", "a.test.ts")).toBe(1);
    expect(prBloat.countMockSpyCalls('const el = (\n  <p>\n    Say "hello {jest.fn()} world"\n  </p>\n);', "a.test.tsx")).toBe(1);
    expect(prBloat.countMockSpyCalls("const html = tag<Props>`<div>hi</div>\n<p>bye</p>`;\nconst fn = jest.fn();", "a.test.tsx")).toBe(1);
    expect(prBloat.countMockSpyCalls("const chars = [.../`/.source];\nconst fn = jest.fn();", "a.test.ts")).toBe(1);
    expect(prBloat.countMockSpyCalls('const x = { a: 1 } / f("["); const re = /`/; const fn = jest.fn();', "a.test.ts")).toBe(1);
    expect(prBloat.countSourceGrepCalls('import { promises as fsAsync } from "node:fs"; await fsAsync.readFile("src/a.ts", "utf8");', "a.test.ts")).toBe(1);
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs"; import { tmpdir } from "node:os"; const d = tmpdir(); fs.readFileSync(path.join(d, "..", "src", "a.ts"), "utf8");', "a.test.ts")).toBe(1);
    expect(prBloat.findMaxPbtNumRuns('fc.assert(prop, { "numRuns": 1000 });', "a.test.ts")).toBe(1000);
  });

  test("Pass 4: TSX normal strings stay masked, slop-ratchet passes raw source to TS, same-line regex & O(N) bracket memo, and fs/decl edge cases", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const slopRatchet = require("../scripts/check-slop-ratchet.cjs");
    // [P1-1] Self-closing JSX ternary & indented JS array/arg strings with `{...}` stay masked (0 mocks)
    expect(prBloat.countMockSpyCalls('const s = ok ? <Foo /> : "call {foo} jest.fn()";\n', "a.test.tsx")).toBe(0);
    expect(prBloat.countMockSpyCalls('const arr = [\n  "call {foo} jest.fn()",\n];\n', "a.test.tsx")).toBe(0);
    expect(prBloat.countMockSpyCalls('fn(\n  "call {foo} jest.fn()"\n);\n', "a.test.tsx")).toBe(0);
    // [P1-1] check-slop-ratchet preserves metrics after `"glob /* {id}"`, JSX `http://` and `/*`, while masking JSX `{/* ... */}` & trailing comments before `}`
    const tsxGlobSrc = [
      'const pat = [\n  "glob /* {id}",\n];',
      "export function Demo(x: any) { useEffect(() => { setTimeout(() => {}, 10); }, []); return pat[0] + x; }",
    ].join("\n");
    expect(slopRatchet.scanSourceMetrics("src/components/Demo.tsx", tsxGlobSrc)).toMatchObject({ useEffect: 1, rawTimers: 1, explicitAny: 1 });
    expect(slopRatchet.scanSourceMetrics("src/components/Url.tsx", "export function A() { return <div><code>http://127.0.0.1:*</code><code>/*</code>{/* useEffect(() => {}, []) */}</div>; }\nexport function B(x: any) { useEffect(() => { setTimeout(() => {}, 10); }, []); return x; /* setTimeout(() => {}, 5) */ }\n")).toMatchObject({ useEffect: 1, rawTimers: 1, explicitAny: 1 });
    expect(prBloat.countMockSpyCalls('const cfg = {\n  glob: "/*/{id}",\n};\nrender(<div><code>http://127.0.0.1:*</code><code>src/*</code>{/* jest.fn() */}</div>);\nconst fn = jest.fn();\n', "a.test.tsx")).toBe(1);
    expect(prBloat.countMockSpyCalls("const fn = <T,> /* jest.fn() */ (a: T) => a;\nconst g = <T extends Foo> // jest.fn()\n  (a: T) => a;\n", "a.test.tsx")).toBe(0);
    expect(prBloat.countMockSpyCalls("const C = () => <p>Example: /*</p>;\nconst D = () => (\n  <div>\n    /*\n  </div>\n);\nconst E = () => <div><code>URL: http://example.com</code>{jest.fn()}</div>;\nconst F = () => <div>Click \"{a}\" then {jest.fn()} and \"ok\"</div>;\nconst s = jest.fn();\n", "a.test.tsx")).toBe(3);

    // [P1-2] Same-line comma-separated regex, O(N) on `> /[;` / `;/[` / `}/[` / `numRuns:` spaces, and optional `?.<T>()` / `!()`
    expect(prBloat.countMockSpyCalls('const x = { a: 1 } / f("["), re = /`/;\nconst fn = jest.fn();\n', "a.test.ts")).toBe(1);
    expect(prBloat.countMockSpyCalls("const a = jest.fn?.<string>(); const b = jest['fn']?.<string>(); const c = jest.fn!();", "a.test.ts")).toBe(3);
    const t0 = Date.now();
    prBloat.scanJsTsSource("> /[;".repeat(10000), "a.ts");
    prBloat.scanJsTsSource(";/[".repeat(10000), "a.ts");
    prBloat.scanJsTsSource("/[".repeat(16000) + "][]", "a.ts");
    prBloat.scanJsTsSource("}/[".repeat(8000) + "]" + "a".repeat(8000) + "/0", "a.ts");
    prBloat.findMaxPbtNumRuns("numRuns:" + " ".repeat(32000) + "x", "a.test.ts");
    prBloat.countSourceGrepCalls("fs.readFileSync(".repeat(10000), "a.test.ts");
    expect(Date.now() - t0).toBeLessThan(350);

    // [P1-3] Multi-arg path.join, path.posix.join, `(target)`/chained `as`/`satisfies`, `fs.readFileSync?.()`, bracket/destructured fs, skip decls
    expect(prBloat.countSourceGrepCalls("function readFile(p: string) { return p; }\nclass R { readFile(p: string) { return p; } }\n", "a.test.ts")).toBe(0);
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs"; import { tmpdir } from "node:os"; const d = tmpdir(); void d; const r = __dirname; fs.readFileSync(path.join("dashboard", "src", "app", "page.tsx"), "utf8"); fs.readFileSync(path.posix.join(r, "a.ts"), "utf8"); fs.readFileSync((r as unknown as string) satisfies string, "utf8");', "a.test.ts")).toBe(3);
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs"; fs.readFileSync?.("src/a.ts", "utf8"); fs["readFileSync"]("src/a.ts", "utf8"); const { readFileSync: rf } = fs; rf("src/b.ts", "utf8");', "a.test.ts")).toBe(3);

    // Stage 1 audit regressions: ternaries/ASI, paired JSX backticks, JSX `{a > b}` / `{cond && "..."}`, `as string` inside path.join, O(N) bracket+tail+nested calls
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs";\nconst x = ok ? fs.readFileSync("src/app/page.tsx", "utf8") : { a: 1 };\n', "a.test.ts")).toBe(1);
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs";\nfs.readFileSync("src/app/page.tsx", "utf8")\n{ expect(1).toBe(1) }\n', "a.test.ts")).toBe(1);
    expect(prBloat.countMockSpyCalls('const { fn } = jest;\nconst x = ok ? fn() : { a: 1 };\n', "a.test.ts")).toBe(1);
    expect(prBloat.countMockSpyCalls('export const el = <p>Use `cmd {jest.fn()}`</p>;\nconst a = jest.fn();\n', "a.test.tsx")).toBe(2);
    expect(prBloat.countMockSpyCalls('export const el = <div>{a > b /* jest.fn() */}</div>;\n', "a.test.tsx")).toBe(0);
    expect(prBloat.countMockSpyCalls('export const el = <div>{a > b && "call {jest.fn()}"}</div>;\n', "a.test.tsx")).toBe(0);
    expect(prBloat.countMockSpyCalls('<div>\n  {cond &&\n    "glob /* {id}"\n  }\n</div>\nconst fn = jest.fn();\n', "a.test.tsx")).toBe(1);
    expect(prBloat.countSourceGrepCalls('import fs from "node:fs";\nimport { tmpdir } from "node:os";\nconst d = tmpdir(); void d;\nfs.readFileSync(path.join("dashboard", "src/app/page.tsx" as string), "utf8");\n', "a.test.ts")).toBe(1);
    const t1 = Date.now();
    prBloat.scanJsTsSource("}/[".repeat(8000) + "][a]", "a.ts");
    prBloat.scanJsTsSource("}/[".repeat(8000) + "]" + "a".repeat(16000), "a.ts");
    prBloat.scanJsTsSource("}/ [".repeat(4000) + "] " + "a".repeat(16000) + "; x /", "a.ts");
    prBloat.scanJsTsSource("'\\".repeat(40000), "a.tsx");
    prBloat.countSourceGrepCalls("fs.readFileSync(".repeat(4000) + '"a"' + ")".repeat(4000), "a.test.ts");
    expect(Date.now() - t1).toBeLessThan(250);
    // Pass 4 lexer closures: TS generic division, multiline JSX `{1} \``, and TSX apostrophe keywords
    expect(prBloat.countMockSpyCalls('type N<T> = number;\nconst x = 1 as N<string> / 2 + (jest.fn(), jest.spyOn(console, "log"), 1) / 2;\n', "a.test.ts")).toBe(2);
    expect(prBloat.countMockSpyCalls("const el = (\n  <div>\n    {1} `\n    {jest.fn()}\n    {jest.fn()}\n  </div>\n);\n", "a.test.tsx")).toBe(2);
    expect(prBloat.countMockSpyCalls("import'x'; const a = jest.fn(); const b = 'ok' as'ok';\n", "a.test.tsx")).toBe(1);
  });
});
