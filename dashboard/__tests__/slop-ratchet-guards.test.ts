import { RuleTester, type Rule } from "eslint";
import * as tsParser from "@typescript-eslint/parser";
import { hivraRatchetPlugin } from "../eslint-rules/slop-ratchet-guards.cjs";
import {
  evaluateRatchet,
  scanSourceMetrics,
  stripCommentsAndStrings,
} from "../scripts/check-slop-ratchet.cjs";

const ruleTester = new RuleTester({
  languageOptions: {
    parser: tsParser,
    ecmaVersion: 2022,
    sourceType: "module",
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

ruleTester.run(
  "no-server-import-in-client",
  hivraRatchetPlugin.rules["no-server-import-in-client"] as unknown as Rule.RuleModule,
  {
    valid: [
      { code: 'import type { Foo } from "@/lib/services/instance-service";' },
      { code: 'import { type Bar } from "@/lib/supabase/admin";' },
      { code: 'import { clientLog } from "@/lib/client/logger";' },
      { code: 'export type { Foo } from "@/lib/services/instance-service";' },
      { code: 'export { type Bar } from "@/lib/supabase/admin";' },
      { code: 'export type * from "@/lib/ops/flags";' },
    ],
    invalid: [
      {
        code: 'import { launchInstance } from "@/lib/services/instance-service";',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
      {
        code: 'import { createAdminClient } from "@/lib/supabase/admin";',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
      {
        code: 'import { sshExec } from "@/lib/hetzner/ssh";',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
      {
        code: 'export { runSweep } from "@/lib/recovery/dormant-reclaim";',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
      {
        code: 'const mod = import("@/lib/ops/flags");',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
      {
        code: 'export * from "@/lib/ops/flags";',
        errors: [{ message: /Client code must not runtime-import server module/ }],
      },
    ],
  }
);

ruleTester.run(
  "no-ui-import-in-services",
  hivraRatchetPlugin.rules["no-ui-import-in-services"] as unknown as Rule.RuleModule,
  {
    valid: [
      { code: 'import { createAdminClient } from "@/lib/supabase/admin";' },
      { code: 'import type { ReactNode } from "react";' },
      { code: 'export type * from "@/hooks/useTokenGeoAccess";' },
    ],
    invalid: [
      {
        code: 'import { useState } from "react";',
        errors: [{ message: /Server service\/API code must not runtime-import UI module/ }],
      },
      {
        code: 'import { HivraChat } from "@/components/hivra/HivraChat";',
        errors: [{ message: /Server service\/API code must not runtime-import UI module/ }],
      },
      {
        code: 'import { useTokenGeoAccess } from "@/hooks/useTokenGeoAccess";',
        errors: [{ message: /Server service\/API code must not runtime-import UI module/ }],
      },
      {
        code: 'export { HivraChat } from "@/components/hivra/HivraChat";',
        errors: [{ message: /Server service\/API code must not runtime-import UI module/ }],
      },
      {
        code: 'const mod = import("@/components/hivra/HivraChat");',
        errors: [{ message: /Server service\/API code must not runtime-import UI module/ }],
      },
    ],
  }
);

ruleTester.run(
  "no-new-use-effect",
  hivraRatchetPlugin.rules["no-new-use-effect"] as unknown as Rule.RuleModule,
  {
    valid: [
      {
        code: "const derived = items.length;",
        options: [{ baseline: { "*": 0 } }],
      },
      {
        code: "useEffect(() => {}, []);",
        options: [{ baseline: { "*": 1 } }],
      },
    ],
    invalid: [
      {
        code: "useEffect(() => {}, []);",
        options: [{ baseline: { "*": 0 } }],
        errors: [{ message: /Avoid useEffect in product UI/ }],
      },
      {
        code: "useEffect(() => {}, []); React.useEffect(() => {}, []);",
        options: [{ baseline: { "*": 1 } }],
        errors: [{ message: /exceeded its ratcheted useEffect ceiling/ }],
      },
    ],
  }
);

ruleTester.run(
  "no-new-raw-timers",
  hivraRatchetPlugin.rules["no-new-raw-timers"] as unknown as Rule.RuleModule,
  {
    valid: [
      {
        code: "useManagedTimer(fn, 500);",
        options: [{ baseline: { "*": 0 } }],
      },
      {
        code: "window.setTimeout(fn, 100);",
        options: [{ baseline: { "*": 1 } }],
      },
    ],
    invalid: [
      {
        code: "setTimeout(fn, 100);",
        options: [{ baseline: { "*": 0 } }],
        errors: [{ message: /Avoid raw setTimeout/ }],
      },
      {
        code: "setInterval(fn, 100); requestAnimationFrame(fn);",
        options: [{ baseline: { "*": 1 } }],
        errors: [{ message: /exceeded its ratcheted raw-timer ceiling/ }],
      },
      {
        code: "self.setTimeout(fn, 100);",
        options: [{ baseline: { "*": 0 } }],
        errors: [{ message: /Avoid raw setTimeout/ }],
      },
    ],
  }
);

describe("check-slop-ratchet scanner and evaluator", () => {
  test("ignores useEffect and timers inside strings and comments", () => {
    const src = `
      // useEffect(() => {}, []);
      /* setTimeout(x, 10) */
      const msg = "setInterval(foo, 100) as any";
      export function clean(x: unknown) { return x; }
    `;
    expect(stripCommentsAndStrings(src)).not.toContain("setInterval");
    const metrics = scanSourceMetrics("src/components/Clean.tsx", src);
    expect(metrics.useEffect).toBe(0);
    expect(metrics.rawTimers).toBe(0);
    expect(metrics.explicitAny).toBe(0);
  });

  test("counts UI useEffect, timers, suppressions, any, and god-file lines accurately", () => {
    const src = [
      "// eslint-disable-next-line no-console",
      "// @ts-expect-error legacy",
      "export function Legacy(x: any) {",
      "  useEffect(() => { setTimeout(() => {}, 10); }, []);",
      "  return x as any;",
      "}",
    ].join("\n");
    const m = scanSourceMetrics("src/components/Legacy.tsx", src);
    expect(m.useEffect).toBe(1);
    const hookM = scanSourceMetrics("src/hooks/useCustom.ts", src);
    expect(hookM.useEffect).toBe(1);
    expect(hookM.rawTimers).toBe(1);
    const primM = scanSourceMetrics("src/hooks/primitives/useTest.ts", src);
    expect(primM.useEffect).toBe(0);
    expect(primM.rawTimers).toBe(0);
    expect(primM.explicitAny).toBe(2);
    expect(m.rawTimers).toBe(1);
    expect(m.eslintDisable).toBe(1);
    expect(m.tsSuppress).toBe(1);
    expect(m.explicitAny).toBe(2);
    expect(m.godFileLines).toBe(0);
  });

  test("evaluateRatchet flags increases and reports reductions", () => {
    const baseline = {
      useEffect: { "src/components/A.tsx": 2, "src/components/B.tsx": 3 },
      rawTimers: {},
      eslintDisable: {},
      tsSuppress: {},
      explicitAny: {},
      godFileLines: {},
    };
    const current = {
      useEffect: {
        "src/components/A.tsx": 3,
        "src/components/B.tsx": 1,
        "src/components/New.tsx": 1,
      },
      rawTimers: {},
      eslintDisable: {},
      tsSuppress: {},
      explicitAny: {},
      godFileLines: {},
    };
    const res = evaluateRatchet(baseline, current);
    expect(res.ok).toBe(false);
    expect(res.violations.map((v: { file: string }) => v.file)).toEqual([
      "src/components/A.tsx",
      "src/components/New.tsx",
    ]);
    expect(res.reductions).toEqual([
      { category: "useEffect", file: "src/components/B.tsx", allowed: 3, actual: 1 },
    ]);
  });
});
