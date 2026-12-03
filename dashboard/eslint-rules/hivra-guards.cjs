const DOMAIN_LITERAL_RE =
  /^(?:https?:\/\/)?(?:\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|org|net|io|ai|cloud|dev|app|co|gov|edu|example|local|internal)$/i;

const URL_IDENT_RE = /(?:url|origin|endpoint|href|host)/i;

const POLY_TRIM_REGEX_RE = /(?:\\\/|\\s)\+\$$/;

const LOCAL_MAC_PATH_RE = /\/Users\/([^/\s"'\`]+)/g;
const LOCAL_PRIVATE_TMP_RE = new RegExp("\\/" + "private\\/" + "tmp(?:\\/|\\b)");
const LIVE_FLEET_HOST_RE = /(?<![A-Za-z0-9])pve\d+(?![A-Za-z0-9])/i;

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

const hivraGuardsPlugin = {
  rules: {
    "no-polynomial-trim-regex": noPolynomialTrimRegex,
    "no-html-script-regex": noHtmlScriptRegex,
    "no-url-substring-host-check": noUrlSubstringHostCheck,
    "no-bypassed-payer-guard": noBypassedPayerGuard,
    "no-unhygienic-test-fixtures": noUnhygienicTestFixtures,
  },
};

module.exports = { hivraGuardsPlugin };
