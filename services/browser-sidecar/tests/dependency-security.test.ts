import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";
import * as htmlparser2 from "htmlparser2";
import { simpleParser } from "mailparser";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")) as {
  packages: Record<string, { version?: string; resolved?: string }>;
};
const copiesOf = (name: string) => Object.entries(lock.packages)
  .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
  .map(([path, info]) => ({ path, version: info.version ?? "0.0.0" }));

function atLeast(version: string, minimum: string): boolean {
  const actual = version.split(".").map(Number);
  const floor = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    if (actual[index] !== floor[index]) return actual[index] > floor[index];
  }
  return true;
}

describe("reviewed dependency security floors (2026-09-21)", () => {
  it.each([
    ["deepmerge-ts", "8.0.0"],
    ["domutils", "4.1.0"],
    ["html-to-text", "10.0.1"],
    ["nanoid", "3.3.18"],
    ["fastify", "5.12.1"],
    ["nodemailer", "9.1.1"],
    ["vitest", "4.1.12"],
    ["@vitest/mocker", "4.1.12"],
    ["vite", "8.3.3"],
    ["zod", "4.6.6"],
  ])("keeps every %s copy at least %s", (name, minimum) => {
    const copies = copiesOf(name);
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) {
      expect(copy.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect({ path: copy.path, secure: atLeast(copy.version, minimum) })
        .toEqual({ path: copy.path, secure: true });
    }
  });

  it("keeps registry tarball names aligned with package versions after source redaction", () => {
    for (const [path, info] of Object.entries(lock.packages)) {
      if (!info.resolved || !info.version) continue;
      const url = new URL(info.resolved);
      if (url.hostname !== "registry.npmjs.org") continue;
      const name = path.split("/node_modules/").at(-1)!.replace(/^node_modules\//, "").split("/").at(-1)!;
      expect(decodeURIComponent(url.pathname).split("/").at(-1), path).toBe(`${name}-${info.version}.tgz`);
    }
  });

  it("patches both fast-uri major lines without forcing a cross-major override", () => {
    const copies = copiesOf("fast-uri");
    expect(copies.length).toBeGreaterThan(0);
    const floors: Record<string, string> = { "3": "3.1.9", "4": "4.2.3" };
    for (const copy of copies) {
      expect(copy.version).toMatch(/^\d+\.\d+\.\d+$/);
      const minimum = floors[copy.version.split(".")[0]];
      expect(minimum).toBeDefined();
      expect(atLeast(copy.version, minimum)).toBe(true);
    }
  });

  it("does not normalize an encoded scheme into a new authority or raw header characters", () => {
    // Exercise the actual v3 copy loaded by Fastify's validator, not a mock or
    // an unrelated root dependency. GHSA-jqff-g426-hqxp permits either rejecting
    // an invalid scheme or preserving its escaped structure, never decoding it
    // into an authority/header delimiter.
    const require = createRequire(import.meta.url);
    const compilerRequire = createRequire(require.resolve("@fastify/ajv-compiler"));
    const uri = compilerRequire("fast-uri") as {
      normalize(value: string): string;
      parse(value: string): { host?: string };
    };
    expect(uri.normalize("https://example.test/path")).toBe("https://example.test/path");
    for (const value of ["%2f%2fevil.example:/pwn", "%u002f%u002fevil.example:/pwn", "https%0d%0aX-Test:injected"]) {
      let normalized: string;
      try {
        normalized = uri.normalize(value);
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        continue;
      }
      expect(normalized).not.toMatch(/[\r\n]/);
      expect(uri.parse(normalized).host).toBeUndefined();
    }
  });

  it("the real mail parser still extracts a verification code from HTML", async () => {
    const parsed = await simpleParser([
      "From: fixture@example.test", "To: user@example.test", "Subject: Verification",
      "MIME-Version: 1.0", "Content-Type: text/html; charset=utf-8", "",
      "<html><body><p>Your code is <strong>123456</strong>.</p></body></html>",
    ].join("\r\n"));
    expect(parsed.text).toContain("123456");
    expect(parsed.subject).toBe("Verification");
  });

  it("handles nested/wide HTML without removeSubsets quadratic DoS or recursion stack overflow (CVE-2026-145165 et al.)", () => {
    // Exercise the actual domutils loaded by htmlparser2 (not a mock).
    // GHSA-42h4-gpjh-8xhf / CVE-2026-145165: pass ONLY deep leaf nodes (no intermediate
    // ancestors) so vulnerable domutils <= 4.0.2 cannot exit its parent walk after 1 hop
    // and hits O(N^2 * depth) (~2.2s for 2,500 leaves under 2,500 nested divs vs <5ms on 4.1.x).
    const nestedHtml = `${"<div>".repeat(2500)}${"<span>x</span>".repeat(2500)}${"</div>".repeat(2500)}`;
    const nestedDoc = htmlparser2.parseDocument(nestedHtml);
    const outerRoot = nestedDoc.children[0];
    const deepLeaves = htmlparser2.DomUtils.findAll((el) => el.name === "span", nestedDoc.children);
    expect(deepLeaves.length).toBe(2500);

    const tLeaves = performance.now();
    const keptLeaves = htmlparser2.DomUtils.removeSubsets([...deepLeaves]);
    expect(keptLeaves.length).toBe(2500);
    expect(performance.now() - tLeaves).toBeLessThan(1000);

    const tRooted = performance.now();
    const rooted = htmlparser2.DomUtils.removeSubsets([outerRoot, ...deepLeaves]);
    expect(rooted).toEqual([outerRoot]);
    expect(performance.now() - tRooted).toBeLessThan(1000);

    // GHSA-f3vc-4w2g-4762 (CVE-2026-145167) & GHSA-5pwf-qwq7-cwxj (CVE-2026-145166):
    // domutils <= 4.0.2 overflowed the call stack on 10k-20k nested tags in textContent()/findOne().
    // Target the innermost <i> tag at depth 25,000 so findOne() must traverse the full tree.
    const deepHtml = `${"<b>".repeat(25000)}<i>ok</i>${"</b>".repeat(25000)}`;
    const deepDoc = htmlparser2.parseDocument(deepHtml);
    expect(htmlparser2.DomUtils.textContent(deepDoc)).toBe("ok");
    const innermost = htmlparser2.DomUtils.findOne((el) => el.name === "i", deepDoc.children);
    expect(innermost?.name).toBe("i");
  });
});
