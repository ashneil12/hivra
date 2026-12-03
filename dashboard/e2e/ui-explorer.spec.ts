import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test } from "@playwright/test";

const REPO_ROOT = path.resolve(__dirname, "../..");
const FEATURE_MAP_PATH = path.join(REPO_ROOT, "docs", "feature-map.json");

const FORBIDDEN_LABEL_RE =
  /delete|destroy|remove|cancel|upgrade|pay|charge|subscribe|deploy|launch|sign\s*up|create\s*account|submit|top\s*up|withdraw|checkout|billing|buy/i;

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function loadSafePublicRoutes(): string[] {
  const raw = JSON.parse(fs.readFileSync(FEATURE_MAP_PATH, "utf8")) as {
    features: Array<{
      surface: string;
      readOnlyExplorerSafe: boolean;
      routes: string[];
    }>;
  };
  const routes = new Set<string>();
  for (const f of raw.features) {
    if (f.surface === "public" && f.readOnlyExplorerSafe) {
      for (const r of f.routes) {
        if (!r.includes("[")) routes.add(r);
      }
    }
  }
  return [...routes].sort();
}

test.describe("non-destructive property-based UI explorer", () => {
  test("seeded read-only walk maintains zero pageerrors, 5xx responses, and hydration failures", async ({
    page,
    baseURL,
  }) => {
    const defaultDateSeed = Number.parseInt(
      new Date().toISOString().slice(0, 10).replace(/-/g, ""),
      10
    );
    const seed = parsePositiveIntEnv(process.env.EXPLORER_SEED, defaultDateSeed);
    const maxSteps = parsePositiveIntEnv(process.env.EXPLORER_STEPS, 10);
    const rng = createRng(seed);
    const safeRoutes = loadSafePublicRoutes();
    expect(safeRoutes.length).toBeGreaterThan(0);

    const targetOrigin = new URL(baseURL ?? "http://127.0.0.1:3000").origin;
    const violations: Array<{ step: number; kind: string; detail: string }> = [];
    const trace: Array<{ step: number; action: string; url: string }> = [];
    let currentStep = 0;

    page.on("pageerror", (err) => {
      violations.push({ step: currentStep, kind: "pageerror", detail: err.message });
    });

    page.on("console", (msg) => {
      if (msg.type() === "error") {
        const text = msg.text();
        if (/hydration|mismatch|uncaught|typeerror|referenceerror/i.test(text)) {
          violations.push({ step: currentStep, kind: "console.error", detail: text });
        }
      }
    });

    page.on("response", (res) => {
      try {
        if (new URL(res.url()).origin === targetOrigin && res.status() >= 500) {
          violations.push({
            step: currentStep,
            kind: "http-5xx",
            detail: `${res.status()} ${res.url()}`,
          });
        }
      } catch {
        return;
      }
    });

    const viewports = [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ];

    for (let step = 1; step <= maxSteps; step += 1) {
      currentStep = step;
      const route = safeRoutes[Math.floor(rng() * safeRoutes.length)];
      const vp = viewports[Math.floor(rng() * viewports.length)];
      await page.setViewportSize(vp);

      const response = await page.goto(route, { waitUntil: "domcontentloaded", timeout: 30_000 });
      trace.push({ step, action: `goto ${route} (${vp.width}x${vp.height})`, url: page.url() });

      if (response && response.status() >= 400) {
        violations.push({
          step,
          kind: response.status() >= 500 ? "navigation-5xx" : "navigation-4xx",
          detail: `${response.status()} ${route}`,
        });
      }

      const bodyText = await page.evaluate(() => document.body?.innerText?.trim() ?? "");
      if (bodyText.length === 0) {
        violations.push({ step, kind: "blank-page", detail: route });
      } else if (/Application error: a client-side exception has occurred/i.test(bodyText)) {
        violations.push({ step, kind: "next-error-boundary", detail: route });
      }

      const safeButtons = page.locator("summary, [role='tab']");
      const count = await safeButtons.count();
      if (count > 0) {
        const idx = Math.floor(rng() * Math.min(count, 8));
        const candidate = safeButtons.nth(idx);
        const label = (
          ((await candidate.textContent().catch(() => "")) ?? "") +
          " " +
          ((await candidate.getAttribute("aria-label").catch(() => "")) ?? "")
        ).trim();
        if (label && !FORBIDDEN_LABEL_RE.test(label) && (await candidate.isVisible().catch(() => false))) {
          await candidate.click({ timeout: 3000 }).catch(() => undefined);
          trace.push({ step, action: `click "${label.slice(0, 40)}"`, url: page.url() });
        }
      }
    }

    if (violations.length > 0) {
      const outDir = process.env.EXPLORER_ARTIFACT_DIR || path.join(os.tmpdir(), "hivra-ui-explorer");
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(
        path.join(outDir, `repro-${seed}.json`),
        JSON.stringify({ seed, targetOrigin, trace, violations }, null, 2) + "\n"
      );
    }

    expect(violations, `UI explorer seed=${seed} found violations`).toEqual([]);
  });
});
