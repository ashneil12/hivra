#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const REPO_ROOT = path.resolve(__dirname, "../..");
const FEATURE_MAP_PATH = path.join(REPO_ROOT, "docs", "feature-map.json");
const APP_DIR = path.join(REPO_ROOT, "dashboard", "src", "app");

const VALID_SURFACES = new Set(["public", "authenticated", "operator"]);
const VALID_RISKS = new Set(["tiny", "normal", "high"]);

function routeToPageFile(route, appDir = APP_DIR) {
  const clean = route === "/" ? "" : route.replace(/^\//, "");
  return path.join(appDir, clean, "page.tsx");
}

function apiRouteToFile(route, appDir = APP_DIR) {
  const clean = route.replace(/^\//, "");
  return path.join(appDir, clean, "route.ts");
}

// Route groups organize source without adding a URL segment. Private folders
// have no route, and intercepted/parallel views belong to the host page.
function listPageRoutes(dir, segments = [], routes = new Set()) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (/^[_@]|^\(\.{1,3}\)/.test(entry.name)) continue;
      const next = /^\(.*\)$/.test(entry.name) ? segments : [...segments, entry.name];
      listPageRoutes(path.join(dir, entry.name), next, routes);
    } else if (/^page\.(tsx?|jsx?)$/.test(entry.name)) {
      routes.add("/" + segments.join("/"));
    }
  }
  return routes;
}

function validateFeatureMap(map, repoRoot = REPO_ROOT) {
  const errors = [];
  const appDir = path.join(repoRoot, "dashboard", "src", "app");

  if (!map || typeof map !== "object" || !Array.isArray(map.features)) {
    return { ok: false, errors: ["docs/feature-map.json must export { version, features: [] }"] };
  }

  const pageRoutes = listPageRoutes(appDir);
  const mappedRoutes = new Set();
  const seenIds = new Set();
  for (const feature of map.features) {
    const id = feature?.id;
    if (typeof id !== "string" || !/^[a-z0-9-]+$/.test(id)) {
      errors.push(`Invalid feature id: ${JSON.stringify(id)}`);
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`Duplicate feature id: ${id}`);
    }
    seenIds.add(id);

    if (!VALID_SURFACES.has(feature.surface)) {
      errors.push(`[${id}] Invalid surface: ${feature.surface}`);
    }
    if (!VALID_RISKS.has(feature.risk)) {
      errors.push(`[${id}] Invalid risk: ${feature.risk}`);
    }
    if (feature.surface === "operator" && feature.readOnlyExplorerSafe) {
      errors.push(`[${id}] Operator feature must never be marked readOnlyExplorerSafe: true`);
    }

    if (!Array.isArray(feature.routes) || feature.routes.length === 0) {
      errors.push(`[${id}] Must list at least one route`);
    } else {
      for (const route of feature.routes) {
        const pageFile = routeToPageFile(route, appDir);
        mappedRoutes.add(route);
        if (!pageRoutes.has(route)) {
          errors.push(`[${id}] Route "${route}" has no page file at ${path.relative(repoRoot, pageFile)}`);
        }
        if (feature.readOnlyExplorerSafe && /\[/.test(route)) {
          errors.push(`[${id}] Dynamic route "${route}" cannot be readOnlyExplorerSafe without concrete fixture`);
        }
      }
    }

    for (const apiRoute of feature.apiRoutes ?? []) {
      const routeFile = apiRouteToFile(apiRoute, appDir);
      if (!fs.existsSync(routeFile)) {
        errors.push(`[${id}] API route "${apiRoute}" has no handler at ${path.relative(repoRoot, routeFile)}`);
      }
    }

    for (const owner of feature.owningFiles ?? []) {
      const abs = path.join(repoRoot, owner);
      if (!fs.existsSync(abs)) {
        errors.push(`[${id}] Missing owningFile: ${owner}`);
      }
    }

    for (const unitTest of feature.unitTests ?? []) {
      const abs = path.resolve(repoRoot, unitTest);
      if (!abs.startsWith(repoRoot + path.sep) || !fs.existsSync(abs)) {
        errors.push(`[${id}] Missing unitTest: ${unitTest}`);
      }
    }

    for (const spec of feature.e2eSpecs ?? []) {
      const abs = path.resolve(repoRoot, spec);
      if (!abs.startsWith(repoRoot + path.sep) || !fs.existsSync(abs)) {
        errors.push(`[${id}] Missing e2eSpec: ${spec}`);
      }
    }
  }

  for (const route of pageRoutes) {
    if (!mappedRoutes.has(route)) errors.push(`Unmapped page route: ${route}`);
  }

  return { ok: errors.length === 0, errors, featureCount: seenIds.size };
}

function main() {
  if (!fs.existsSync(FEATURE_MAP_PATH)) {
    console.error("FAIL feature-map: missing docs/feature-map.json");
    return 1;
  }
  const map = JSON.parse(fs.readFileSync(FEATURE_MAP_PATH, "utf8"));
  const result = validateFeatureMap(map, REPO_ROOT);
  if (!result.ok) {
    console.error("FAIL feature-map drift detected:\n");
    for (const e of result.errors) console.error("  - " + e);
    return 1;
  }
  console.log(`PASS feature-map: ${result.featureCount} features verified against disk routes, APIs, and specs.`);
  return 0;
}

if (require.main === module) {
  process.exit(main());
}

module.exports = {
  FEATURE_MAP_PATH,
  apiRouteToFile,
  routeToPageFile,
  validateFeatureMap,
};
