import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { evaluateUiQuality, extractFirstPartyAssetPath } from "../catalog-curator/verify-candidate.mjs";
import {
  allocateNextPort,
  cleanProse,
  GITHUB_APP_HOST_PORT,
  toCatalogSlug,
} from "../catalog-curator/synthesize-manifest.mjs";
import {
  assertVerifiedEvidence,
  syncRouteGrammarDoc,
  syncStatusMdText,
} from "../catalog-curator/sync-catalog-registry.mjs";

describe("catalog-curator quality gate helpers", () => {
  it("rejects blank HTML and disguised error pages while accepting real app HTML", () => {
    assert.equal(evaluateUiQuality("<html><body>ok</body></html>", "text/html").ok, false);
    assert.equal(
      evaluateUiQuality("<!doctype html><html><head><title>500 Internal Server Error</title></head><body>500 Internal Server Error</body></html>", "text/html").ok,
      false,
    );
    assert.equal(
      evaluateUiQuality("<!doctype html><html><body><pre>Cannot GET /</pre><span>padded body text to exceed 64 bytes easily</span></body></html>", "text/html").ok,
      false,
    );
    const validHtml = "<!doctype html><html><head><title>My App</title><script src=\"/assets/app.js\"></script></head><body><div id=\"root\">Welcome to My App</div></body></html>";
    assert.equal(evaluateUiQuality(validHtml, "text/html").ok, true);
    assert.equal(extractFirstPartyAssetPath(validHtml, "/"), "/assets/app.js");
  });

  it("ignores external CDN assets and resolves relative first-party assets", () => {
    const html = `<!doctype html><html><head>
      <script src="https://cdn.example.com/lib.js"></script>
      <link rel="stylesheet" href="static/main.css">
    </head><body></body></html>`;
    assert.equal(extractFirstPartyAssetPath(html, "/app/home"), "/app/static/main.css");
  });
});

describe("catalog-curator port allocator and prose sanitizer", () => {
  it("skips GITHUB_APP_HOST_PORT (3500) when allocating sequential ports", () => {
    const used = new Set();
    for (let p = 3200; p < GITHUB_APP_HOST_PORT; p += 1) used.add(p);
    const next = allocateNextPort(used);
    assert.equal(next, GITHUB_APP_HOST_PORT + 1);
  });

  it("produces clean slugs and removes em/en dashes from copy", () => {
    const existing = new Set(["cool-app"]);
    assert.equal(toCatalogSlug("Cool_App", existing), "cool-app-2");
    const cleaned = cleanProse("Fast — modern – tool\nfor teams", 100, "Fallback description.");
    assert.equal(/[\u2013\u2014]/.test(cleaned), false);
    assert.equal(cleaned, "Fast - modern - tool for teams");
  });
});

describe("catalog-curator registry sync helpers", () => {
  it("refuses manifests without passing evidence", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hivra-ev-test-"));
    try {
      writeFileSync(path.join(dir, "good.json"), JSON.stringify({ verdict: "pass" }));
      writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ verdict: "fail" }));
      assert.doesNotThrow(() => assertVerifiedEvidence([{ id: "good" }], dir));
      assert.throws(() => assertVerifiedEvidence([{ id: "bad" }], dir), /verdict is fail/);
      assert.throws(() => assertVerifiedEvidence([{ id: "missing" }], dir), /missing evidence/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs route-grammar cases idempotently and updates STATUS.md count", () => {
    const base = { cases: [] };
    const once = syncRouteGrammarDoc(base, ["demo-app"]);
    const twice = syncRouteGrammarDoc(once, ["demo-app"]);
    assert.equal(once.cases.length, 2);
    assert.equal(twice.cases.length, 2);
    assert.deepEqual(once.cases[0], {
      family: "value-set",
      input: "/dashboard/launch?profile=demo-app&stage=choose",
      expect: "/dashboard/launch?profile=demo-app&stage=choose",
    });
    assert.equal(
      syncStatusMdText("The catalog now holds 84 entries today.", 120),
      "The catalog now holds 120 entries today.",
    );
  });
});
