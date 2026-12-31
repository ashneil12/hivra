import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import lockfile from "../package-lock.json";

function compareSemver(left: string, right: string): number {
  const leftParts = left.split(".").map((part) => Number.parseInt(part, 10));
  const rightParts = right.split(".").map((part) => Number.parseInt(part, 10));

  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const leftValue = leftParts[index] ?? 0;
    const rightValue = rightParts[index] ?? 0;
    if (leftValue !== rightValue) return leftValue - rightValue;
  }

  return 0;
}

describe("dependency security", () => {
  const packages = lockfile.packages as Record<string, { version?: string }>;
  const copiesOf = (name: string) => Object.entries(packages)
    .filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`))
    .map(([path, info]) => ({ path, version: info.version ?? "0.0.0" }));

  // Dated release floor, not a substitute for a current advisory scan. Includes
  // the 2026-08-25 Next.js critical fixes, which were newer than repo alerts,
  // and the 2026-09-30 advisories: GHSA-vcvr-r3jv-pc5j (next/og ImageResponse
  // RCE, fixed in next 16.3.6; 16.3.8 is the newest 16.x), the undici 7.29.x
  // advisories (fixed in 7.30.0) and the DOMPurify IN_PLACE hook advisory
  // GHSA-p98j-92pf-mc4p (fixed in 3.4.16).
  it.each([
    ["next", "16.4.6"],
    ["dompurify", "3.5.1"],
    ["undici", "7.30.2"],
    ["sharp", "0.35.4"],
    ["cross-spawn", "7.1.0"],
    ["handlebars", "4.7.10"],
    ["ws", "8.23.4"],
    ["parse5", "8.1.1"],
    ["postcss", "8.5.23"],
    ["nanoid", "3.3.18"],
    ["fflate", "0.4.9"],
    ["@humanfs/node", "0.16.8"],
    ["zod", "4.6.6"],
  ])("keeps every %s copy at the reviewed security floor %s", (name, minimum) => {
    const copies = copiesOf(name);
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) {
      expect(copy.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect({ path: copy.path, secure: compareSemver(copy.version, minimum) >= 0 })
        .toEqual({ path: copy.path, secure: true });
    }
  });

  it.each([
    ["js-yaml", { "3": "3.15.3", "4": "4.3.3" }],
    ["brace-expansion", { "1": "1.1.21", "5": "5.0.12" }],
    ["semver", { "6": "6.3.2", "7": "7.8.6" }],
    ["minimatch", { "3": "3.1.5", "11": "11.0.25" }],
  ] as const)("keeps every %s major line on its reviewed patch", (name, floors) => {
    const copies = copiesOf(name);
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) {
      expect(copy.version).toMatch(/^\d+\.\d+\.\d+$/);
      const minimum = (floors as Record<string, string>)[copy.version.split(".")[0]];
      expect(minimum).toBeDefined();
      expect(compareSemver(copy.version, minimum)).toBeGreaterThanOrEqual(0);
    }
  });

  it("keeps the Next framework, environment loader, third parties and lint plugin aligned", () => {
    const next = copiesOf("next")[0].version;
    for (const name of ["@next/env", "@next/third-parties", "eslint-config-next", "@next/eslint-plugin-next"]) {
      expect(copiesOf(name).map((copy) => copy.version)).toEqual([next]);
    }
  });

  it("does not install a PostCSS version vulnerable to GHSA-qx2v-qp2m-jg93", () => {
    const packages = lockfile.packages as Record<string, { version?: string }>;
    const postcssCopies = Object.entries(packages)
      .filter(([packagePath]) => packagePath === "node_modules/postcss" || packagePath.endsWith("/node_modules/postcss"))
      .map(([packagePath, packageInfo]) => ({
        packagePath,
        version: packageInfo.version ?? "0.0.0",
      }));

    expect(postcssCopies).not.toHaveLength(0);
    expect(postcssCopies).toEqual(
      postcssCopies.map((copy) => ({
        ...copy,
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      }))
    );
    expect(
      postcssCopies.filter((copy) => compareSemver(copy.version, "8.5.10") < 0)
    ).toEqual([]);
  });

  // The Cloudflare worker packages carry undici only as a dev-only dependency
  // of Miniflare, which pins one exact version. An override in each manifest
  // keeps the lockfile at the reviewed floor, so these copies cannot fall back
  // to a version with the 2026-09-30 advisories.
  it.each([
    "host-relay-worker",
    "posthog-proxy-worker",
    "venice-proxy-worker",
    "lite-agent-worker",
    "memory-worker",
  ])("keeps the %s undici override and lockfile copy at the reviewed floor 7.30.2", (worker) => {
    const dir = join(__dirname, "..", "..", "services", worker);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      overrides?: Record<string, string>;
    };
    const workerLock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version?: string }>;
    };
    expect(manifest.overrides?.undici).toBe("7.30.2");
    const copies = Object.entries(workerLock.packages)
      .filter(([path]) => path === "node_modules/undici" || path.endsWith("/node_modules/undici"))
      .map(([path, info]) => ({ path, version: info.version ?? "0.0.0" }));
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) {
      expect({ path: copy.path, secure: compareSemver(copy.version, "7.30.2") >= 0 })
        .toEqual({ path: copy.path, secure: true });
    }
  });

  it.each([
    "browser-sidecar",
    "host-relay-worker",
    "posthog-proxy-worker",
    "venice-proxy-worker",
    "lite-agent-worker",
    "memory-worker",
  ])("keeps the %s semver override and lockfile copy at the reviewed floor 7.8.6", (service) => {
    const dir = join(__dirname, "..", "..", "services", service);
    const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      overrides?: Record<string, string>;
    };
    const serviceLock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8")) as {
      packages: Record<string, { version?: string }>;
    };
    const configuredFloor = manifest.overrides?.semver ?? manifest.overrides?.["semver@^7"];
    expect(configuredFloor).toBe("7.8.6");
    const copies = Object.entries(serviceLock.packages)
      .filter(([path]) => path === "node_modules/semver" || path.endsWith("/node_modules/semver"))
      .map(([path, info]) => ({ path, version: info.version ?? "0.0.0" }));
    expect(copies.length).toBeGreaterThan(0);
    for (const copy of copies) {
      expect(copy.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect({ path: copy.path, secure: compareSemver(copy.version, "7.8.6") >= 0 })
        .toEqual({ path: copy.path, secure: true });
    }
  });

  it("does not install an undici version vulnerable to the <7.28.0 TLS/SOCKS5/cache advisories", () => {
    // GHSA-vmh5-mc38-953g (TLS bypass), GHSA-hm92-r4w5-c3mj (SOCKS5 pool reuse),
    // GHSA-vxpw-j846-p89q (WS DoS), GHSA-pr7r-676h-xcf6 (shared-cache disclosure),
    // GHSA-p88m-4jfj-68fv (Set-Cookie header injection) — all fixed in undici 7.28.0.
    const packages = lockfile.packages as Record<string, { version?: string }>;
    const undiciCopies = Object.entries(packages)
      .filter(([packagePath]) => packagePath === "node_modules/undici" || packagePath.endsWith("/node_modules/undici"))
      .map(([packagePath, packageInfo]) => ({
        packagePath,
        version: packageInfo.version ?? "0.0.0",
      }));

    expect(undiciCopies).not.toHaveLength(0);
    expect(undiciCopies).toEqual(
      undiciCopies.map((copy) => ({
        ...copy,
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
      }))
    );
    expect(
      undiciCopies.filter((copy) => compareSemver(copy.version, "7.28.0") < 0)
    ).toEqual([]);
  });

  it("handles consecutive low surrogates in parse5 without crashing (GHSA-wp8c-jm64-5g84 / CVE-2026-133245)", () => {
    const script = [
      'import * as parse5 from "parse5";',
      'const payloads = ["<div>\\uDC00\\uDC00</div>", "<a\\uDC00\\uDC00>", "<div \\uDC00\\uDC00>", "<!DOCTYPE \\uDC00\\uDC00>"];',
      'for (const p of payloads) { parse5.parse(p); parse5.parseFragment(p); }',
      'const errors = [];',
      'parse5.parse("<div>\\uDC00\\uDC00</div>", { onParseError: (e) => errors.push(e.code) });',
      'if (errors.filter((c) => c === "surrogate-in-input-stream").length !== 2) throw new Error(`expected 2 surrogate errors, got ${JSON.stringify(errors)}`);',
      'process.stdout.write("ok");',
    ].join(" ");
    const out = execFileSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        cwd: join(__dirname, ".."),
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "" },
        timeout: 10_000,
      }
    );
    expect(out).toBe("ok");
  });

  // 2026-12-09 Node.js security release (v22.24.0 / v26.15.1):
  // - CRITICAL CVE-2026-143945 (V8 JSON.parse memory corruption / RCE in Node 26 <=26.15.0)
  // - HIGH CVE-2026-143941 (HTTP/2 stream.respondWithFD UAF remote crash)
  // - HIGH CVE-2026-143942 (TLS 1.2 client-cert renegotiation authorization bypass)
  // - HIGH CVE-2026-143943 (TLS bracketed IPv6 server identity verification)
  // - HIGH CVE-2026-143948 (Crypto public PEM parsing prompt flaw)
  it("pins every tracked Dockerfile and CI/release Node.js container image at or above the 2026-12-09 security floor", () => {
    const repoRoot = join(__dirname, "..", "..");
    // 1. Validate every tracked Dockerfile in the repo through the real scanner
    // (covers multi-ARG, line continuations, partial/default interpolation,
    // global-vs-stage ARG scoping, missing digests, :latest, and vulnerable digests).
    const scanOut = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import { execFileSync } from "node:child_process";',
          'import { readFileSync } from "node:fs";',
          'import path from "node:path";',
          'import { extractDockerfileIssues, VULNERABLE_BASE_IMAGE_DIGESTS } from "./scripts/security/scan-cves.mjs";',
          'const root = process.cwd();',
          'const tracked = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" }).split("\\0").filter(Boolean);',
          'const dockerfiles = tracked.filter((rel) => /(^|\\/)Dockerfile(\\.[^/]+)?$/.test(rel));',
          'const issues = [];',
          'for (const rel of dockerfiles) issues.push(...extractDockerfileIssues(rel, readFileSync(path.join(root, rel), "utf8")));',
          'process.stdout.write(JSON.stringify({ dockerfiles: dockerfiles.length, issues, vulnerableDigests: Object.keys(VULNERABLE_BASE_IMAGE_DIGESTS) }));',
        ].join(" "),
      ],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: "" },
        timeout: 10_000,
      }
    );
    const parsed = JSON.parse(scanOut) as {
      dockerfiles: number;
      issues: Array<{ file: string; line: number; image: string; reason: string }>;
      vulnerableDigests: string[];
    };
    expect(parsed.dockerfiles).toBeGreaterThanOrEqual(4);
    expect(parsed.issues).toEqual([]);

    // 2. Validate pinned Node.js container image assignments in CI workflows and
    // release verification scripts across all valid Node image forms
    // (node:22, node:22.23.5-alpine, node:22-alpine3.25@sha256:..., node@sha256:...,
    // node:latest, docker.io/library/node:...).
    const vulnerableDigests = new Set(parsed.vulnerableDigests.map((d) => d.toLowerCase()));
    const nonDockerfileTargets = [
      {
        file: ".github/workflows/dashboard-ci.yml",
        linePattern: /^\s*DEBIAN_IMAGE:\s*(\S+)\s*$/,
      },
      {
        file: "scripts/release/test-canary-qa-writer-fence.sh",
        linePattern: /^\s*node_image=(\S+)\s*$/,
      },
      {
        file: "scripts/release/test-managed-launch-bridge.sh",
        linePattern: /^\s*node_image=(\S+)\s*$/,
      },
    ];
    const nodeImagePattern = /^(?:docker\.io\/library\/)?node(?::[a-z0-9._-]+)?(?:@(sha256:[a-f0-9]{64}))?$/i;
    for (const target of nonDockerfileTargets) {
      const lines = readFileSync(join(repoRoot, target.file), "utf8").split(/\r?\n/);
      const matchedRefs: string[] = [];
      for (const rawLine of lines) {
        const lineMatch = target.linePattern.exec(rawLine);
        if (!lineMatch) continue;
        const ref = lineMatch[1].replace(/^["']|["']$/g, "");
        matchedRefs.push(ref);
        const imageMatch = nodeImagePattern.exec(ref);
        expect({ file: target.file, ref, validNodeRef: Boolean(imageMatch) }).toEqual({
          file: target.file,
          ref,
          validNodeRef: true,
        });
        const digest = imageMatch?.[1]?.toLowerCase() ?? null;
        expect({ file: target.file, ref, pinned: Boolean(digest) }).toEqual({
          file: target.file,
          ref,
          pinned: true,
        });
        expect({
          file: target.file,
          ref,
          vulnerable: digest ? vulnerableDigests.has(digest) : true,
        }).toEqual({ file: target.file, ref, vulnerable: false });
      }
      expect(matchedRefs.length).toBeGreaterThan(0);
    }
  });
});
