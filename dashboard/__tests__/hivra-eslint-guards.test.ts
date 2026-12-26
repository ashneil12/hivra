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

  it("catches forbidden internal terms in public API JSON serializers", () => {
    const gvisorMsgs = lintCode(
      'export async function GET() { return NextResponse.json({ isolation: "gvisor" }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(gvisorMsgs).toHaveLength(1);
    expect(gvisorMsgs[0].message).toContain("gvisor");
    expect(gvisorMsgs[0].message).toContain("isolated cloud sandbox");

    const runscMsgs = lintCode(
      'export async function GET() { return Response.json({ driver: "runsc" }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(runscMsgs).toHaveLength(1);
    expect(runscMsgs[0].message).toContain("runsc");

    const wcsMsgs = lintCode(
      'export const card = { product: "Web Craft Studio" };',
      "hivra/no-public-serializer-leaks",
      "src/app/api/catalog/route.ts"
    );
    expect(wcsMsgs).toHaveLength(1);
    expect(wcsMsgs[0].message).toContain("Hivra Design");

    const paramBandMsgs = lintCode(
      'export async function GET() { return NextResponse.json({ tier: "8B-12B" }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/catalog/route.ts"
    );
    expect(paramBandMsgs).toHaveLength(1);
    expect(paramBandMsgs[0].message).toContain("8B-12B");

    const okComparisonAndLog = lintCode(
      'export function check(a: { computer_substrate: string }) { if (a.computer_substrate === "gvisor") { log.info("gvisor ready"); return NextResponse.json({ isolation: "isolated_sandbox", product: "Hivra Design" }); } }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(okComparisonAndLog).toHaveLength(0);

    const shorthandMsgs = lintCode(
      'export async function GET() { const isolation = "gvisor"; return NextResponse.json({ isolation }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(shorthandMsgs).toHaveLength(1);

    const newResponseMsgs = lintCode(
      'export async function GET() { return new Response(JSON.stringify({ backend: "runsc" })); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(newResponseMsgs).toHaveLength(1);

    const okDbInsert = lintCode(
      'export async function POST(db: any) { await db.from("sandboxes").insert({ runtime: "gvisor" }); return NextResponse.json({ ok: true }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(okDbInsert).toHaveLength(0);

    const okFunctionBoundary = lintCode(
      'export const cfg = { name: () => { const internal = "gvisor"; return launch(internal); } };',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(okFunctionBoundary).toHaveLength(0);

    const okMemberAccessAndShadowing = lintCode(
      'function internal(db: any) { const mode = "gvisor"; return db.from("x").insert({ mode }); } export async function GET(req: any, mode: string) { const isolation = "gvisor"; await req.db.eq("i", isolation); return NextResponse.json({ label: req.isolation, mode }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(okMemberAccessAndShadowing).toHaveLength(0);

    const interpolatedTemplateVarMsgs = lintCode(
      'export async function GET(host: string) { const msg = `Powered by gVisor on ${host}`; return NextResponse.json({ message: msg }); }',
      "hivra/no-public-serializer-leaks",
      "src/lib/v1/sandboxes-create.ts"
    );
    expect(interpolatedTemplateVarMsgs).toHaveLength(1);

    const objectVarMsgs = lintCode(
      'export async function GET() { const payload = { backend: "runsc" }; return NextResponse.json(payload); }',
      "hivra/no-public-serializer-leaks",
      "src/lib/v1/sandboxes-create.ts"
    );
    expect(objectVarMsgs).toHaveLength(1);

    const ternaryAsConstMsgs = lintCode(
      'export async function GET(isSandbox: boolean) { const isolation = isSandbox ? ("gvisor" as const) : ("kvm" as const); return NextResponse.json({ isolation }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(ternaryAsConstMsgs).toHaveLength(1);
    expect(ternaryAsConstMsgs[0].message).toContain("gvisor");

    const tsSatisfiesAndNonNullMsgs = lintCode(
      'export async function GET() { const raw = ("runsc" satisfies string)!; return NextResponse.json({ backend: raw }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(tsSatisfiesAndNonNullMsgs).toHaveLength(1);
    expect(tsSatisfiesAndNonNullMsgs[0].message).toContain("runsc");

    const aliasedObjectMsgs = lintCode(
      'export async function GET() { const b = "runsc"; const p = { backend: b }; return NextResponse.json(p); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(aliasedObjectMsgs).toHaveLength(1);

    const spreadObjectMsgs = lintCode(
      'export async function GET() { const base = { backend: "runsc" }; const p = { ...base, ok: true }; return NextResponse.json(p); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(spreadObjectMsgs).toHaveLength(1);

    const logicalAndArrayMsgs = lintCode(
      'export async function GET(fallback?: string) { const mode = fallback ?? "gvisor"; const list = [mode]; return NextResponse.json({ modes: list }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(logicalAndArrayMsgs).toHaveLength(1);

    const templateExprAliasMsgs = lintCode(
      'export async function GET() { const b = "runsc"; const note = `sandbox=${b}`; return NextResponse.json({ note }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(templateExprAliasMsgs).toHaveLength(1);

    const tsTypeAssertionMsgs = lintCode(
      'export async function GET() { const label = <const>"Web Craft Studio"; return NextResponse.json({ label }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/catalog/route.ts"
    );
    expect(tsTypeAssertionMsgs).toHaveLength(1);
    expect(tsTypeAssertionMsgs[0].message).toContain("Hivra Design");

    const okInternalHelperCall = lintCode(
      'export async function POST() { await launchRemote({ runtime: "gvisor" }); return NextResponse.json({ ok: true }); }',
      "hivra/no-public-serializer-leaks",
      "src/app/api/v1/sandboxes/route.ts"
    );
    expect(okInternalHelperCall).toHaveLength(0);
  });

  it("blocks literal synthetic secret tokens in test fixtures and allows runtime-assembled fixtures", () => {
    const stripeLiteral = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");
    const badMsgs = lintCode(
      `const secret = "${stripeLiteral}";`,
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/secret-fixture.test.ts"
    );
    expect(badMsgs).toHaveLength(1);
    expect(badMsgs[0].message).toContain("npm run preflight");
    expect(badMsgs[0].message).toContain("dynamically at runtime");

    const slackUnderscoreLiteral =
      ["xoxb", "123456789012", "123456789012", "aBcDeFgHiJkLmNoPqRsTuVwX"].join("-") + "_test";
    const slackMsgs = lintCode(
      `const token = "${slackUnderscoreLiteral}";`,
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/secret-fixture.test.ts"
    );
    expect(slackMsgs).toHaveLength(1);
    expect(slackMsgs[0].message).toContain("dynamically at runtime");

    const okMsgs = lintCode(
      'const secret = ["sk", "live", "51AbCdEfGhIjKlMnOpQrStUvWxYz"].join("_");',
      "hivra/no-unhygienic-test-fixtures",
      "src/lib/__tests__/secret-fixture.test.ts"
    );
    expect(okMsgs).toHaveLength(0);
  });

  it("catches banned user-facing vocabulary in both .tsx and .ts UI copy modules with glossary fix-hints (replays PR #306/#307, #948)", () => {
    const tsxMsgs = lintCode(
      'export function Strip() { return <button aria-label="Sandbox runtime preset">Choose runtime</button>; }',
      "hivra/no-banned-user-copy",
      "src/components/dashboard/SandboxQuickLaunchStrip.tsx"
    );
    expect(tsxMsgs.length).toBeGreaterThanOrEqual(1);
    expect(tsxMsgs[0].message).toContain('"runtime"');
    expect(tsxMsgs[0].message).toContain("Say agent instead.");

    const tsCopyModuleMsgs = lintCode(
      'export const PRESETS = [{ id: "hermes", description: "Autonomous Hermes agent runtime with tools." }];',
      "hivra/no-banned-user-copy",
      "src/components/dashboard/command-center/command-center-types.ts"
    );
    expect(tsCopyModuleMsgs).toHaveLength(1);
    expect(tsCopyModuleMsgs[0].message).toContain('"runtime"');
    expect(tsCopyModuleMsgs[0].message).toContain("Say agent instead.");

    const okCleanCopy = lintCode(
      'export const PRESETS = [{ id: "runtime", description: "Autonomous Hermes agent with tools." }]; export function Check({ kind }: { kind: string }) { if (kind === "runtime") { log.info("runtime check"); } return <div className="runtime-card">Choose agent</div>; }',
      "hivra/no-banned-user-copy",
      "src/components/dashboard/SandboxQuickLaunchStrip.tsx"
    );
    expect(okCleanCopy).toHaveLength(0);
  });
});
