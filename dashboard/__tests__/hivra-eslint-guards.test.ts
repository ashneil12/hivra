import { Linter, type ESLint } from "eslint";
import * as tsParser from "@typescript-eslint/parser";
import { hivraGuardsPlugin } from "../eslint-rules/hivra-guards.cjs";

function lintCode(
  code: string,
  ruleId: string,
  filename = "src/lib/example.ts"
) {
  const linter = new Linter();
  return linter.verify(
    code,
    [
      {
        files: ["**/*.{ts,tsx,js,mjs}"],
        languageOptions: {
          parser: tsParser,
          parserOptions: { ecmaFeatures: { jsx: true } },
        },
        plugins: { hivra: hivraGuardsPlugin as unknown as ESLint.Plugin },
        rules: { [ruleId]: "error" },
      },
    ],
    { filename }
  );
}

describe("hivra custom ESLint guards catch real past mistakes", () => {
  it("catches polynomial trailing-slash regex (replays 64f0c42ab / PR #1071 / PR #1104)", () => {
    const msgs = lintCode(
      'export const clean = (origin: string) => origin.replace(/\\/+$/, "");',
      "hivra/no-polynomial-trim-regex"
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].message).toContain("trimTrailingSlashes");

    const ok = lintCode(
      'import { trimTrailingSlashes } from "@/lib/string-utils"; export const clean = (o: string) => trimTrailingSlashes(o);',
      "hivra/no-polynomial-trim-regex"
    );
    expect(ok).toHaveLength(0);
  });

  it("catches <script> HTML strip regex (replays f11e57faa / PR #1052)", () => {
    const msgs = lintCode(
      'export const strip = (html: string) => html.replace(/<script[\\s\\S]*?<\\/script>/gi, "");',
      "hivra/no-html-script-regex"
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].message).toContain("DOMParser");

    const ok = lintCode(
      'export const strip = (html: string) => new DOMParser().parseFromString(html, "text/html").body.textContent ?? "";',
      "hivra/no-html-script-regex"
    );
    expect(ok).toHaveLength(0);
  });

  it("catches incomplete URL substring host check (replays PR #1121 & agent-sleep-ui.ts)", () => {
    const msgs = lintCode(
      'export const isCanary = (appUrl: string) => appUrl.includes("canary.hermesos.cloud");',
      "hivra/no-url-substring-host-check"
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].message).toContain("hasHostname");

    const ok = lintCode(
      'export const isCanary = (appUrl: string) => new URL(appUrl).hostname === "canary.hermesos.cloud";',
      "hivra/no-url-substring-host-check"
    );
    expect(ok).toHaveLength(0);

    const filePathOk = lintCode(
      'export const isReadme = (url: string) => url.includes("USER.md");',
      "hivra/no-url-substring-host-check"
    );
    expect(filePathOk).toHaveLength(0);
  });

  it("catches fail-open resolveEffectiveSubscription() in destructive recovery code (replays dormant-reclaim.ts:756)", () => {
    const msgs = lintCode(
      'export async function sweep(userId: string) { return await resolveEffectiveSubscription(userId); }',
      "hivra/no-bypassed-payer-guard",
      "src/lib/recovery/dormant-reclaim.ts"
    );
    expect(msgs).toHaveLength(1);
    expect(msgs[0].message).toContain("hasAnyPaidEntitlement");

    const okStrict = lintCode(
      'export async function sweep(userId: string) { return await resolveEffectiveSubscription(userId, { strict: true }); }',
      "hivra/no-bypassed-payer-guard",
      "src/lib/recovery/dormant-reclaim.ts"
    );
    expect(okStrict).toHaveLength(0);
  });

  it("catches developer local paths and live pve<N> hostnames in test fixtures (replays cf316bdc4 & 9edb20ac6)", () => {
    const macMsgs = lintCode(
      `const fixturePath = "${["/Users", "realdev", "Projects", "hivra"].join("/")}";`,
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/sample.test.ts"
    );
    expect(macMsgs).toHaveLength(1);
    expect(macMsgs[0].message).toContain("/Users/example/");

    const pveMsgs = lintCode(
      `const node = "${"pv" + "e3"}";`,
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/sample.test.ts"
    );
    expect(pveMsgs).toHaveLength(1);
    expect(pveMsgs[0].message).toContain("fixturenode1");

    const cleanMsgs = lintCode(
      'const path = "/Users/example/work"; const node = "fixturenode1";',
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/sample.test.ts"
    );
    expect(cleanMsgs).toHaveLength(0);
  });
});
