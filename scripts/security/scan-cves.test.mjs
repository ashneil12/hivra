import assert from "node:assert/strict";
import test from "node:test";
import {
  buildReport,
  classifyFinding,
  extractDockerfileIssues,
  extractFixedVersion,
  isSameMajor,
  matchKevSet,
  parseOsvResults,
  renderMarkdown,
} from "./scan-cves.mjs";

test("classifyFinding separates auto-patch-safe, sealed provisioner, zero-day, and major/manual lanes", () => {
  assert.equal(
    classifyFinding({
      ecosystem: "npm",
      version: "16.3.8",
      fixedVersion: "16.4.6",
      severity: "CRITICAL",
      kev: false,
      source: "dashboard/package-lock.json",
    }),
    "auto-patch-safe",
  );

  assert.equal(
    classifyFinding({
      ecosystem: "npm",
      version: "3.25.76",
      fixedVersion: "4.6.6",
      severity: "HIGH",
      kev: false,
      source: "dashboard/package-lock.json",
    }),
    "manual-or-major",
  );

  assert.equal(
    classifyFinding({
      ecosystem: "npm",
      version: "2.0.7",
      fixedVersion: "2.0.8",
      severity: "CRITICAL",
      kev: true,
      source: "dashboard/provisioner/deepseek-harness/package-lock.json",
    }),
    "requires-provisioner-release",
  );

  assert.equal(
    classifyFinding({
      ecosystem: "npm",
      version: "1.2.3",
      fixedVersion: null,
      severity: "HIGH",
      kev: false,
      source: "dashboard/package-lock.json",
    }),
    "unpatched-zero-day",
  );

  assert.equal(
    classifyFinding({
      ecosystem: "crates.io",
      version: "0.18.2",
      fixedVersion: "0.18.3",
      severity: "HIGH",
      kev: false,
      source: "apps/windows/HivraDesktop/src-tauri/Cargo.lock",
    }),
    "manual-or-major",
  );
});

test("isSameMajor treats 0.x minor bumps as breaking and >=1.x minor/patch bumps as safe", () => {
  assert.equal(isSameMajor("16.3.8", "16.4.6"), true);
  assert.equal(isSameMajor("3.25.76", "4.6.6"), false);
  assert.equal(isSameMajor("0.35.4", "0.35.5"), true);
  assert.equal(isSameMajor("0.18.5", "0.20.0"), false);
});

test("extractFixedVersion selects the same-major fix above the installed version instead of an older branch fix", () => {
  const vuln = {
    affected: [
      {
        package: { name: "vite", ecosystem: "npm" },
        ranges: [
          { events: [{ introduced: "6.0.0" }, { fixed: "6.4.4" }] },
          { events: [{ introduced: "8.0.0" }, { fixed: "8.3.3" }] },
        ],
      },
    ],
  };
  assert.equal(extractFixedVersion(vuln, "vite", "npm", "8.3.0"), "8.3.3");
});

test("matchKevSet matches CVE aliases case-insensitively", () => {
  const kevSet = new Set(["CVE-2026-12345"]);
  assert.deepEqual(matchKevSet(["GHSA-xxxx-yyyy-zzzz", "cve-2026-12345"], kevSet), [
    "CVE-2026-12345",
  ]);
  assert.deepEqual(matchKevSet(["GHSA-xxxx-yyyy-zzzz"], kevSet), []);
});

test("extractDockerfileIssues flags latest and unpinned images while allowing digests, scratch, ARGs, and stage aliases", () => {
  const dockerfile = [
    "ARG UPSTREAM_IMAGE",
    "FROM node:22-bookworm-slim@sha256:83f487e0a63425e5b4d146fb5e5be574bcbe1b7b843d3ebafdd95eaf7767a7e5 AS deps",
    "FROM ${UPSTREAM_IMAGE} AS runtime",
    "FROM scratch AS empty",
    "FROM deps AS final",
    "FROM busybox:1.37 AS unpinned_tag",
    "FROM ubuntu:latest AS latest_tag",
  ].join("\n");

  const issues = extractDockerfileIssues("test/Dockerfile", dockerfile);
  assert.deepEqual(issues, [
    { file: "test/Dockerfile", line: 6, image: "busybox:1.37", reason: "missing-sha256-digest" },
    { file: "test/Dockerfile", line: 7, image: "ubuntu:latest", reason: "uses-latest-tag" },
  ]);
});

test("parseOsvResults + buildReport + renderMarkdown sort KEV first and render summary tables", () => {
  const osvJson = {
    results: [
      {
        source: { path: "/repo/dashboard/package-lock.json" },
        packages: [
          {
            package: { name: "example-lib", version: "2.1.0", ecosystem: "npm" },
            groups: [{ ids: ["GHSA-1111-2222-3333"], max_severity: "9.8" }],
            vulnerabilities: [
              {
                id: "GHSA-1111-2222-3333",
                aliases: ["CVE-2026-99999"],
                summary: "Zero-day RCE",
                database_specific: { severity: "CRITICAL" },
                affected: [{ package: { name: "example-lib", ecosystem: "npm" }, ranges: [] }],
              },
            ],
          },
        ],
      },
    ],
  };

  const findings = parseOsvResults(osvJson, "/repo", new Set(["CVE-2026-99999"]));
  assert.equal(findings.length, 1);
  assert.equal(findings[0].kev, true);
  assert.equal(findings[0].lane, "unpatched-zero-day");

  const report = buildReport({
    findings,
    dockerfileIssues: [],
    upstreamAdvisories: [],
    kevStatus: "loaded (1 CVEs)",
    upstreamStatus: "loaded",
    scannedAt: "2026-12-01T19:00:00.000Z",
  });
  assert.equal(report.summary.kevCount, 1);
  assert.equal(report.summary.countsByLane["unpatched-zero-day"], 1);

  const md = renderMarkdown(report);
  assert.match(md, /P0: Actively Exploited \(CISA KEV\) & Unpatched Zero-Days/);
  assert.match(md, /example-lib/);
  assert.match(md, /NONE/);
});
