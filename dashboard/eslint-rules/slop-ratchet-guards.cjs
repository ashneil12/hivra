"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DASHBOARD_ROOT = path.resolve(__dirname, "..");
const DEFAULT_BASELINE_PATH = path.join(
  DASHBOARD_ROOT,
  "scripts",
  "slop-ratchet-baseline.json"
);

const SERVER_ONLY_IMPORT_RE =
  /^@\/lib\/(?:services|hetzner|proxmox|server|recovery|ops)(?:\/|$)|^@\/lib\/supabase\/admin$/;
const UI_ONLY_IMPORT_RE = /^(?:react|react-dom|next\/navigation)(?:\/|$)|^@\/(?:components|hooks)\//;
const RAW_TIMER_NAMES = new Set([
  "setTimeout",
  "setInterval",
  "requestAnimationFrame",
  "requestIdleCallback",
]);

let cachedBaseline = null;
let cachedMtime = 0;

function readBaseline(baselinePath = DEFAULT_BASELINE_PATH) {
  try {
    const stat = fs.statSync(baselinePath);
    if (cachedBaseline && cachedMtime === stat.mtimeMs) {
      return cachedBaseline;
    }
    cachedBaseline = JSON.parse(fs.readFileSync(baselinePath, "utf8"));
    cachedMtime = stat.mtimeMs;
    return cachedBaseline;
  } catch {
    return null;
  }
}

function normalizeRelPath(filename) {
  if (!filename || filename === "<input>") return "";
  const abs = path.isAbsolute(filename)
    ? filename
    : path.resolve(DASHBOARD_ROOT, filename);
  return path.relative(DASHBOARD_ROOT, abs).split(path.sep).join("/");
}

function isTypeOnlyImportDeclaration(node) {
  if (node.importKind === "type" || node.exportKind === "type") return true;
  if (
    Array.isArray(node.specifiers) &&
    node.specifiers.length > 0 &&
    node.specifiers.every((s) => s.importKind === "type" || s.exportKind === "type")
  ) {
    return true;
  }
  return false;
}

function getLiteralString(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

function getCeiling(context, category) {
  const optMap = context.options?.[0]?.baseline;
  if (optMap && typeof optMap === "object") {
    const rel = normalizeRelPath(context.filename ?? context.getFilename());
    if (rel in optMap) return optMap[rel];
    return optMap["*"] ?? 0;
  }
  const baseline = readBaseline();
  const rel = normalizeRelPath(context.filename ?? context.getFilename());
  return baseline?.[category]?.[rel] ?? 0;
}

const noServerImportInClient = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow runtime imports or re-exports of server-only modules from client components, hooks, or client libs",
    },
    schema: [],
  },
  create(context) {
    function checkSource(node, source) {
      if (typeof source !== "string") return;
      if (SERVER_ONLY_IMPORT_RE.test(source)) {
        context.report({
          node,
          message:
            'Client code must not runtime-import server module "' +
            source +
            '". Call an API route or use "import type" / move shared pure helpers out of server modules.',
        });
      }
    }

    return {
      ImportDeclaration(node) {
        if (isTypeOnlyImportDeclaration(node)) return;
        checkSource(node, node.source?.value);
      },
      ExportNamedDeclaration(node) {
        if (!node.source || isTypeOnlyImportDeclaration(node)) return;
        checkSource(node, node.source.value);
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        checkSource(node, node.source?.value);
      },
      ImportExpression(node) {
        checkSource(node, getLiteralString(node.source));
      },
    };
  },
};

const noUiImportInServices = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow runtime imports of React/UI modules inside backend services, billing, infra, recovery, ops, or API routes",
    },
    schema: [],
  },
  create(context) {
    function checkSource(node, source) {
      if (typeof source !== "string") return;
      if (UI_ONLY_IMPORT_RE.test(source)) {
        context.report({
          node,
          message:
            'Server service/API code must not runtime-import UI module "' +
            source +
            '". Keep server orchestration pure and decoupled from React UI.',
        });
      }
    }

    return {
      ImportDeclaration(node) {
        if (isTypeOnlyImportDeclaration(node)) return;
        checkSource(node, node.source?.value);
      },
      ExportNamedDeclaration(node) {
        if (!node.source || isTypeOnlyImportDeclaration(node)) return;
        checkSource(node, node.source.value);
      },
      ExportAllDeclaration(node) {
        if (node.exportKind === "type") return;
        checkSource(node, node.source?.value);
      },
      ImportExpression(node) {
        checkSource(node, getLiteralString(node.source));
      },
    };
  },
};

function isUseEffectCall(node) {
  if (node.callee.type === "Identifier" && node.callee.name === "useEffect") {
    return true;
  }
  if (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "useEffect"
  ) {
    return true;
  }
  return false;
}

function getRawTimerName(node) {
  if (node.callee.type === "Identifier" && RAW_TIMER_NAMES.has(node.callee.name)) {
    return node.callee.name;
  }
  if (
    node.callee.type === "MemberExpression" &&
    !node.callee.computed &&
    node.callee.object.type === "Identifier" &&
    (node.callee.object.name === "window" ||
      node.callee.object.name === "globalThis" ||
      node.callee.object.name === "self") &&
    node.callee.property.type === "Identifier" &&
    RAW_TIMER_NAMES.has(node.callee.property.name)
  ) {
    return node.callee.property.name;
  }
  return null;
}

const noNewUseEffect = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow new useEffect calls in product UI and custom hooks beyond the ratcheted file baseline",
    },
    schema: [
      {
        type: "object",
        properties: {
          baseline: { type: "object" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const ceiling = getCeiling(context, "useEffect");
    let count = 0;
    return {
      CallExpression(node) {
        if (!isUseEffectCall(node)) return;
        count += 1;
        if (count > ceiling) {
          context.report({
            node,
            message:
              ceiling === 0
                ? 'Avoid useEffect in product UI. Derive state during render, handle side effects in event handlers, or use a blessed primitive from "@/hooks/primitives" (useManagedTimer, usePolling, useStateMachine).'
                : `File exceeded its ratcheted useEffect ceiling (${count} > ${ceiling}). Extract state/effects into "@/hooks/primitives" or a pure reducer instead of adding another useEffect.`,
          });
        }
      },
    };
  },
};

const noNewRawTimers = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow new raw setTimeout/setInterval/rAF/rIC calls in product UI and custom hooks beyond the ratcheted file baseline",
    },
    schema: [
      {
        type: "object",
        properties: {
          baseline: { type: "object" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const ceiling = getCeiling(context, "rawTimers");
    let count = 0;
    return {
      CallExpression(node) {
        const timerName = getRawTimerName(node);
        if (!timerName) return;
        count += 1;
        if (count > ceiling) {
          context.report({
            node,
            message:
              ceiling === 0
                ? `Avoid raw ${timerName}() in product UI. Use useManagedTimer or usePolling from "@/hooks/primitives" so timers cancel cleanly on unmount and state changes.`
                : `File exceeded its ratcheted raw-timer ceiling (${count} > ${ceiling} via ${timerName}). Use useManagedTimer or usePolling from "@/hooks/primitives".`,
          });
        }
      },
    };
  },
};

const hivraRatchetPlugin = {
  rules: {
    "no-server-import-in-client": noServerImportInClient,
    "no-ui-import-in-services": noUiImportInServices,
    "no-new-use-effect": noNewUseEffect,
    "no-new-raw-timers": noNewRawTimers,
  },
};

module.exports = { hivraRatchetPlugin };
