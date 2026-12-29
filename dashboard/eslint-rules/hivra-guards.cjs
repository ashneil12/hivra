const {
  BANNED_TERMS,
  COPY_ATTRIBUTES,
  NON_COPY_ATTRIBUTES,
  NON_COPY_CALLS,
  isSentenceCopy,
  loadUserCopyBaseline,
  toBaselineRelPath,
} = require("./user-copy-vocabulary-shared.cjs");
const { noPostgrestMutationOrSelect } = require("./no-postgrest-mutation-or-select.cjs");

const DOMAIN_LITERAL_RE =
  /^(?:https?:\/\/)?(?:\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|cloud|dev|app|co|gov|edu|example|local|internal)$/i;

const URL_IDENT_RE = /(?:url|origin|endpoint|href|host)/i;

const POLY_TRIM_REGEX_RE = /(?:\\\/|\\s)\+\$$/;

const LOCAL_MAC_PATH_RE = /\/Users\/([^/\s"'\`]+)/g;
const LOCAL_PRIVATE_TMP_RE = new RegExp("\\/" + "private\\/" + "tmp(?:\\/|\\b)");
const LIVE_FLEET_HOST_RE = /(?<![A-Za-z0-9])pve\d+(?![A-Za-z0-9])/i;
// Scoped per-branch negative lookaheads match each branch's tail class for guaranteed O(N)
// matching and gitleaks parity (e.g., `_`-suffixed Slack tokens). Stripe intentionally uses a
// 20-char tail floor to avoid false-positiving existing allowlisted 16-char placeholders.
const SYNTHETIC_SECRET_LITERAL_RE =
  /\b(?:(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{20,}(?![A-Za-z0-9])|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}(?![A-Za-z0-9])|github_pat_[A-Za-z0-9_]{40,}(?![A-Za-z0-9_])|(?:AKIA|ASIA)[0-9A-Z]{16}(?![A-Za-z0-9])|sb_secret_[A-Za-z0-9_-]{20,}(?![A-Za-z0-9_-])|hven_live_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])|sk-ant-api\d+-[A-Za-z0-9_-]{40,}(?![A-Za-z0-9_-])|sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,}(?![A-Za-z0-9_-])|xox[baprs]-[A-Za-z0-9-]{24,}(?![A-Za-z0-9-]))/;

const FORBIDDEN_PUBLIC_SERIALIZER_TERMS = [
  {
    term: "gvisor",
    pattern: /\bgvisor\b/i,
    instead: 'public product language ("isolated cloud sandbox" / "sandbox")',
  },
  {
    term: "runsc",
    pattern: /\brunsc\b/i,
    instead: 'public product language ("isolated cloud sandbox" / "sandbox")',
  },
  {
    term: "Web Craft Studio",
    pattern: /\bweb\s+craft\s+studio\b/i,
    instead: '"Hivra Design"',
  },
  {
    term: "8B-12B",
    pattern: /\b8b\s*[-–—]\s*12b\b/i,
    instead: 'approved model/plan copy (never expose internal parameter-band jargon)',
  },
];

const PUBLIC_SERIALIZER_CALL_RE = /^(?:json|jsonOk|jsonError|apiSuccess|apiError|ok|fail)$/;
const PUBLIC_SERIALIZER_OBJECT_KEYS = new Set([
  "isolation",
  "substrate",
  "runtime",
  "driver",
  "engine",
  "label",
  "title",
  "description",
  "message",
  "error",
  "summary",
  "subtitle",
  "badge",
  "plan",
  "tier",
  "product",
  "model",
  "modelSize",
  "displayName",
  "name",
  "copy",
  "hint",
  "detail",
  "details",
  "reason",
]);

function getMemberName(node) {
  if (!node) return "";
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return getMemberName(node.property);
  return "";
}

function getStringValue(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value?.cooked ?? null;
  }
  return null;
}

const noPolynomialTrimRegex = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow polynomial anchored-quantifier trim regexes flagged by CodeQL ReDoS",
    },
    schema: [],
  },
  create(context) {
    return {
      Literal(node) {
        if (!node.regex) return;
        const pattern = node.regex.pattern;
        if (POLY_TRIM_REGEX_RE.test(pattern)) {
          context.report({
            node,
            message:
              'Avoid polynomial trim regex /' +
              pattern +
              '/ (flagged by CodeQL ReDoS). Use trimTrailingSlashes() from "@/lib/string-utils" or String.prototype.trimEnd() instead.',
          });
        }
      },
    };
  },
};

const noHtmlScriptRegex = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow stripping <script> tags with regular expressions",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          getMemberName(node.callee.property) !== "replace"
        ) {
          return;
        }
        const firstArg = node.arguments[0];
        if (firstArg?.type === "Literal" && firstArg.regex && /<script/i.test(firstArg.regex.pattern)) {
          context.report({
            node: firstArg,
            message:
              "Avoid stripping <script> tags with a regex (CodeQL bad HTML filtering / incomplete sanitization). Parse with DOMParser or remove script nodes via the DOM instead.",
          });
        }
      },
    };
  },
};

const noUrlSubstringHostCheck = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow .includes(domain) host checks on URL values",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "MemberExpression" ||
          getMemberName(node.callee.property) !== "includes"
        ) {
          return;
        }
        const receiverName = getMemberName(node.callee.object);
        if (!URL_IDENT_RE.test(receiverName)) return;
        const argVal = getStringValue(node.arguments[0]);
        if (!argVal || !DOMAIN_LITERAL_RE.test(argVal)) return;
        context.report({
          node,
          message:
            'Incomplete URL substring host check on "' +
            receiverName +
            '". Use hasHostname() or hasHostnameSuffix() from "@/lib/string-utils" (or new URL(value).hostname) instead.',
        });
      },
    };
  },
};

const noBypassedPayerGuard = {
  meta: {
    type: "problem",
    docs: {
      description: "Require fail-closed options or hasAnyPaidEntitlement in destructive recovery/cron paths",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "resolveEffectiveSubscription"
        ) {
          return;
        }
        const opts = node.arguments[1];
        const hasFailClosed =
          opts?.type === "ObjectExpression" &&
          opts.properties.some(
            (prop) =>
              prop.type === "Property" &&
              prop.key.type === "Identifier" &&
              (prop.key.name === "strict" || prop.key.name === "throwOnQueryError") &&
              prop.value.type === "Literal" &&
              prop.value.value === true
          );
        if (!hasFailClosed) {
          context.report({
            node,
            message:
              'Destructive cron/recovery code must not call resolveEffectiveSubscription() without fail-closed options. Use hasAnyPaidEntitlement() from "@/lib/billing/paid-entitlement-guard" (or pass { throwOnQueryError: true } / { strict: true }).',
          });
        }
      },
    };
  },
};

const noUnhygienicTestFixtures = {
  meta: {
    type: "problem",
    docs: {
      description: "Disallow developer local paths and live fleet hostnames (pve<N>) in test fixtures",
    },
    schema: [],
  },
  create(context) {
    function inspectString(node, text) {
      if (!text) return;
      const hasRealDeveloperHome = [...text.matchAll(LOCAL_MAC_PATH_RE)].some(
        (m) => m[1] !== "example"
      );
      if (hasRealDeveloperHome || LOCAL_PRIVATE_TMP_RE.test(text)) {
        context.report({
          node,
          message:
            "Avoid developer local home or temp paths in tests (fails public-tree-hygiene). Use os.tmpdir() or /Users/example/ instead.",
        });
        return;
      }
      if (LIVE_FLEET_HOST_RE.test(text)) {
        context.report({
          node,
          message:
            'Avoid live fleet hostname pattern "pve<N>" in test fixtures (fails public-tree-hygiene). Use synthetic placeholders like "fixturenode1" instead.',
        });
        return;
      }
      if (SYNTHETIC_SECRET_LITERAL_RE.test(text)) {
        context.report({
          node,
          message:
            'Avoid committing literal secret-shaped test fixtures (fails gitleaks & public-tree-hygiene). Assemble them dynamically at runtime (e.g., ["sk", "live", tail].join("_")) and scrub any committed literal from branch history before running cd dashboard && npm run preflight.',
        });
      }
    }

    return {
      Literal(node) {
        if (typeof node.value === "string") inspectString(node, node.value);
      },
      TemplateElement(node) {
        inspectString(node, node.value?.cooked ?? "");
      },
    };
  },
};

function getPropertyKeyName(node) {
  if (!node) return "";
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  return "";
}

const DB_OR_INTERNAL_CALL_RE = /^(?:insert|update|upsert|delete|eq|neq|in|match|filter|from|rpc|select|order|limit|single|maybeSingle)$/;

function isFunctionBoundary(node) {
  return (
    node.type === "FunctionDeclaration" ||
    node.type === "FunctionExpression" ||
    node.type === "ArrowFunctionExpression"
  );
}

function isInComparisonOrInternalContext(node) {
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (isFunctionBoundary(p)) return false;
    if (
      p.type === "BinaryExpression" &&
      ["===", "!==", "==", "!="].includes(p.operator)
    ) {
      return true;
    }
    if (p.type === "SwitchCase" && p.test === cur) return true;
    if (p.type === "ImportDeclaration" || p.type === "ExportAllDeclaration") return true;
    if (p.type === "TSLiteralType" || p.type === "TSTypeReference") return true;
    if (p.type === "CallExpression") {
      if (
        p.callee.type === "MemberExpression" &&
        ["log", "console", "logger"].includes(getMemberName(p.callee.object))
      ) {
        return true;
      }
      const methodName =
        p.callee.type === "MemberExpression"
          ? getMemberName(p.callee.property)
          : p.callee.type === "Identifier"
            ? p.callee.name
            : "";
      if (DB_OR_INTERNAL_CALL_RE.test(methodName)) {
        return true;
      }
    }
    cur = p;
  }
  return false;
}

function isSerializerCallOrNew(node) {
  if (node.type === "CallExpression") {
    const calleeName =
      node.callee.type === "Identifier"
        ? node.callee.name
        : node.callee.type === "MemberExpression"
          ? getMemberName(node.callee.property)
          : "";
    if (PUBLIC_SERIALIZER_CALL_RE.test(calleeName)) {
      if (node.callee.type === "MemberExpression" && calleeName === "json") {
        const objName = getMemberName(node.callee.object);
        return objName === "NextResponse" || objName === "Response";
      }
      return node.callee.type === "Identifier";
    }
  }
  if (node.type === "NewExpression") {
    const ctorName = getMemberName(node.callee);
    return ctorName === "Response" || ctorName === "NextResponse";
  }
  return false;
}

function isInsidePublicSerializer(node) {
  let matchedPublicKey = false;
  let insideNonSerializerCall = false;
  let cur = node;
  while (cur && cur.parent) {
    const p = cur.parent;
    if (isFunctionBoundary(p)) break;
    if (isSerializerCallOrNew(p)) return true;
    if (p.type === "CallExpression") {
      insideNonSerializerCall = true;
    }
    if (!insideNonSerializerCall && p.type === "Property" && p.value === cur) {
      const keyName = getPropertyKeyName(p.key);
      if (PUBLIC_SERIALIZER_OBJECT_KEYS.has(keyName)) {
        matchedPublicKey = true;
      }
    }
    cur = p;
  }
  return matchedPublicKey && !insideNonSerializerCall;
}

const noPublicSerializerLeaks = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow internal runtime/codename terms (gvisor, runsc, Web Craft Studio, 8B-12B) in public API JSON serializers",
    },
    schema: [],
  },
  create(context) {
    const scopeStack = [new Map()];

    function currentScope() {
      return scopeStack[scopeStack.length - 1];
    }

    function pushScope(params) {
      const scope = new Map();
      if (Array.isArray(params)) {
        for (const param of params) {
          if (param?.type === "Identifier") scope.set(param.name, null);
        }
      }
      scopeStack.push(scope);
    }

    function popScope() {
      if (scopeStack.length > 1) scopeStack.pop();
    }

    function lookupForbidden(name) {
      for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
        if (scopeStack[i].has(name)) {
          return scopeStack[i].get(name);
        }
      }
      return null;
    }

    function matchForbiddenTerm(text) {
      if (!text || text.startsWith("/api/")) return null;
      for (const entry of FORBIDDEN_PUBLIC_SERIALIZER_TERMS) {
        if (entry.pattern.test(text)) return entry;
      }
      return null;
    }

    function extractForbiddenFromExpr(expr) {
      if (!expr) return null;
      const direct = getStringValue(expr);
      if (direct !== null) return matchForbiddenTerm(direct);
      if (
        expr.type === "TSAsExpression" ||
        expr.type === "TSSatisfiesExpression" ||
        expr.type === "TSTypeAssertion" ||
        expr.type === "TSNonNullExpression"
      ) {
        return extractForbiddenFromExpr(expr.expression);
      }
      if (expr.type === "Identifier") {
        return lookupForbidden(expr.name);
      }
      if (expr.type === "ConditionalExpression") {
        return (
          extractForbiddenFromExpr(expr.consequent) ||
          extractForbiddenFromExpr(expr.alternate)
        );
      }
      if (expr.type === "LogicalExpression") {
        return (
          extractForbiddenFromExpr(expr.left) ||
          extractForbiddenFromExpr(expr.right)
        );
      }
      if (expr.type === "BinaryExpression" && expr.operator === "+") {
        return (
          extractForbiddenFromExpr(expr.left) ||
          extractForbiddenFromExpr(expr.right)
        );
      }
      if (expr.type === "TemplateLiteral") {
        for (const q of expr.quasis || []) {
          const hit = matchForbiddenTerm(q.value?.cooked ?? "");
          if (hit) return hit;
        }
        for (const sub of expr.expressions || []) {
          const hit = extractForbiddenFromExpr(sub);
          if (hit) return hit;
        }
        return null;
      }
      if (expr.type === "SpreadElement") {
        return extractForbiddenFromExpr(expr.argument);
      }
      if (expr.type === "ArrayExpression") {
        for (const el of expr.elements || []) {
          const hit = extractForbiddenFromExpr(el);
          if (hit) return hit;
        }
        return null;
      }
      if (expr.type === "ObjectExpression") {
        for (const prop of expr.properties || []) {
          if (prop.type === "Property" && prop.value) {
            const hit = extractForbiddenFromExpr(prop.value);
            if (hit) return hit;
          } else if (prop.type === "SpreadElement" && prop.argument) {
            const hit = extractForbiddenFromExpr(prop.argument);
            if (hit) return hit;
          }
        }
        return null;
      }
      return null;
    }

    function reportTerm(node, entry) {
      context.report({
        node,
        message:
          'Forbidden internal term "' +
          entry.term +
          '" in public API response serializer. Replace with ' +
          entry.instead +
          ".",
      });
    }

    function inspect(node, text) {
      const entry = matchForbiddenTerm(text);
      if (!entry) return;
      if (isInComparisonOrInternalContext(node)) return;
      if (!isInsidePublicSerializer(node)) return;
      reportTerm(node, entry);
    }

    return {
      BlockStatement() {
        pushScope();
      },
      "BlockStatement:exit": popScope,
      FunctionDeclaration(node) {
        pushScope(node.params);
      },
      "FunctionDeclaration:exit": popScope,
      FunctionExpression(node) {
        pushScope(node.params);
      },
      "FunctionExpression:exit": popScope,
      ArrowFunctionExpression(node) {
        pushScope(node.params);
      },
      "ArrowFunctionExpression:exit": popScope,
      VariableDeclarator(node) {
        if (node.id?.type !== "Identifier") return;
        const entry = extractForbiddenFromExpr(node.init);
        currentScope().set(node.id.name, entry);
      },
      AssignmentExpression(node) {
        if (node.left?.type !== "Identifier") return;
        const entry = extractForbiddenFromExpr(node.right);
        for (let i = scopeStack.length - 1; i >= 0; i -= 1) {
          if (scopeStack[i].has(node.left.name)) {
            scopeStack[i].set(node.left.name, entry);
            return;
          }
        }
      },
      Identifier(node) {
        const entry = lookupForbidden(node.name);
        if (!entry) return;
        const parent = node.parent;
        if (
          !parent ||
          (parent.type === "VariableDeclarator" && parent.id === node) ||
          (parent.type === "Property" && parent.key === node) ||
          (parent.type === "MemberExpression" && parent.property === node && !parent.computed)
        ) {
          return;
        }
        if (isInComparisonOrInternalContext(node)) return;
        if (!isInsidePublicSerializer(node)) return;
        reportTerm(node, entry);
      },
      Literal(node) {
        if (typeof node.value === "string") inspect(node, node.value);
      },
      TemplateElement(node) {
        inspect(node, node.value?.cooked ?? "");
      },
    };
  },
};

function getJsxAttributeName(attr) {
  if (!attr || !attr.name) return "";
  if (attr.name.type === "JSXIdentifier") return attr.name.name;
  if (attr.name.type === "JSXNamespacedName") {
    return `${attr.name.namespace.name}:${attr.name.name.name}`;
  }
  return "";
}

function getCallText(node) {
  const prefix = node.type === "NewExpression" ? "new " : "";
  const callee = node.callee;
  if (!callee) return "";
  if (callee.type === "Identifier") return `${prefix}${callee.name}`;
  if (
    callee.type === "MemberExpression" &&
    callee.object?.type === "Identifier" &&
    callee.property?.type === "Identifier"
  ) {
    return `${prefix}${callee.object.name}.${callee.property.name}`;
  }
  return "";
}

function isTypeScriptTypeNode(node) {
  if (!node || typeof node.type !== "string" || !node.type.startsWith("TS")) return false;
  if (
    node.type === "TSAsExpression" ||
    node.type === "TSSatisfiesExpression" ||
    node.type === "TSTypeAssertion" ||
    node.type === "TSNonNullExpression"
  ) {
    return false;
  }
  return true;
}

function isExcludedUserCopyNode(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (
      parent.type === "ImportDeclaration" ||
      parent.type === "ExportNamedDeclaration" ||
      parent.type === "ExportAllDeclaration"
    ) {
      if (parent.source === node) return true;
      if (parent.type === "ImportDeclaration") return true;
    }
    if (parent.type === "JSXAttribute") {
      const name = getJsxAttributeName(parent);
      if (NON_COPY_ATTRIBUTES.test(name)) return true;
      return false;
    }
    if (
      (parent.type === "CallExpression" || parent.type === "NewExpression") &&
      NON_COPY_CALLS.test(getCallText(parent))
    ) {
      return true;
    }
    if (
      parent.type === "BinaryExpression" &&
      ["===", "!==", "==", "!="].includes(parent.operator)
    ) {
      return true;
    }
    if (parent.type === "SwitchCase" && parent.test === node) return true;
    if (
      parent.type === "MemberExpression" &&
      parent.computed &&
      parent.property === node
    ) {
      return true;
    }
    if (isTypeScriptTypeNode(parent)) return true;
  }
  return false;
}

const noBannedUserCopy = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow banned internal/release-stage vocabulary in user-facing UI copy beyond the shrink-only baseline",
    },
    schema: [],
  },
  create(context) {
    const extracted = [];

    function inspectStringNode(node, value) {
      if (typeof value !== "string" || !/[A-Za-z]/.test(value)) return;
      if (isExcludedUserCopyNode(node)) return;
      const parent = node.parent;
      const attribute =
        parent?.type === "JSXAttribute"
          ? parent
          : parent?.type === "JSXExpressionContainer" &&
              parent.parent?.type === "JSXAttribute"
            ? parent.parent
            : null;
      const inJsxChild =
        parent?.type === "JSXExpressionContainer" && !attribute;
      const namedCopy =
        attribute !== null && COPY_ATTRIBUTES.test(getJsxAttributeName(attribute));
      if (namedCopy || inJsxChild || (!attribute && isSentenceCopy(value))) {
        extracted.push({ node, text: value });
      }
    }

    return {
      JSXText(node) {
        const text = String(node.value || "").replace(/\s+/g, " ").trim();
        if (text && /[A-Za-z]/.test(text)) {
          extracted.push({ node, text });
        }
      },
      Literal(node) {
        if (typeof node.value === "string") {
          inspectStringNode(node, node.value);
        }
      },
      TemplateLiteral(node) {
        const text = (node.quasis || [])
          .map((q) => q.value?.cooked ?? "")
          .join(" ");
        inspectStringNode(node, text);
      },
      "Program:exit"() {
        if (extracted.length === 0) return;
        const baseline = loadUserCopyBaseline();
        const relPath = toBaselineRelPath(context.filename || context.getFilename());
        const fileBaseline = baseline[relPath] || {};

        for (const entry of BANNED_TERMS) {
          let total = 0;
          const offendingNodes = [];
          const allowed = fileBaseline[entry.term] ?? 0;
          for (const item of extracted) {
            entry.pattern.lastIndex = 0;
            const matches = item.text.match(entry.pattern);
            if (!matches || matches.length === 0) continue;
            const prevTotal = total;
            total += matches.length;
            if (total > allowed && prevTotal <= allowed) {
              offendingNodes.push(item.node);
            } else if (prevTotal > allowed) {
              offendingNodes.push(item.node);
            }
          }
          if (total > allowed) {
            for (const offendingNode of offendingNodes) {
              context.report({
                node: offendingNode,
                message:
                  'Banned user-facing term "' +
                  entry.term +
                  '" (' +
                  total +
                  " in file, baseline " +
                  allowed +
                  "). Say " +
                  entry.instead +
                  " instead.",
              });
            }
          }
        }
      },
    };
  },
};

const hivraGuardsPlugin = {
  rules: {
    "no-polynomial-trim-regex": noPolynomialTrimRegex,
    "no-html-script-regex": noHtmlScriptRegex,
    "no-url-substring-host-check": noUrlSubstringHostCheck,
    "no-bypassed-payer-guard": noBypassedPayerGuard,
    "no-unhygienic-test-fixtures": noUnhygienicTestFixtures,
    "no-public-serializer-leaks": noPublicSerializerLeaks,
    "no-banned-user-copy": noBannedUserCopy,
    "no-postgrest-mutation-or-select": noPostgrestMutationOrSelect,
  },
};

module.exports = { hivraGuardsPlugin };
