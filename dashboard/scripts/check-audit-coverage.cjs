#!/usr/bin/env node

/**
 * Enforces explicit @hivra-audit declarations on mutating HTTP handlers
 * (POST, PUT, PATCH, DELETE) under guarded API namespaces.
 */
const fs = require("node:fs");
const path = require("node:path");

const API_ROOT = path.resolve(__dirname, "../src/app/api");
const GUARDED_ROUTES = [
  "self-host/auth/setup/route.ts",
  "self-host/updates/route.ts",
  "self-host/backups/schedule/route.ts",
  "self-host/backups/probe/route.ts",
  "self-host/auth/passkeys/route.ts",
  "security/console-unlock/route.ts",
  "infrastructure/ssh-access/route.ts",
  "infrastructure/command-approvals/route.ts",
  "v1/tools/[slug]/route.ts",
  "infrastructure/host-policies/route.ts",
  "infrastructure/fix-proposals/route.ts",
  "infrastructure/spend-budgets/route.ts",
  "infrastructure/secret-vaults/route.ts",
  "infrastructure/daemon-certs/route.ts",
  "infrastructure/host-security-scan/route.ts",
  "integrations/chat-ops/route.ts",
  "mcp/install/route.ts",
  "mcp/hub/route.ts",
  "oauth/register/route.ts",
  "oauth/authorize/route.ts",
  "oauth/token/route.ts",
  "oauth/revoke/route.ts",
];
const MAX_NOT_AUDITED = 2;
const MUTATING_EXPORT = /export\s+(?:async\s+function|const)\s+(?:POST|PUT|PATCH|DELETE)\b/;
const AUDITED_TAG = /@hivra-audit\s+audited\s+event=[a-z0-9._-]+/i;
const NOT_AUDITED_TAG = /@hivra-audit\s+not-audited\s+reason="([^"]+)"/i;

function checkAuditCoverage() {
  const errors = [];
  let auditedCount = 0;
  let notAuditedCount = 0;

  for (const rel of GUARDED_ROUTES) {
    const fullPath = path.join(API_ROOT, rel);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Guarded route missing: ${rel}`);
      continue;
    }
    const content = fs.readFileSync(fullPath, "utf8");
    if (!MUTATING_EXPORT.test(content)) continue;

    if (AUDITED_TAG.test(content)) {
      auditedCount += 1;
      continue;
    }
    const notAudited = NOT_AUDITED_TAG.exec(content);
    if (notAudited) {
      if (notAudited[1].trim().length < 16) {
        errors.push(`@hivra-audit not-audited requires a reason >= 16 chars in ${rel}`);
      } else {
        notAuditedCount += 1;
      }
      continue;
    }
    errors.push(`Missing @hivra-audit declaration on mutating route: ${rel}`);
  }

  if (notAuditedCount > MAX_NOT_AUDITED) {
    errors.push(
      `Too many not-audited routes (${notAuditedCount} > ceiling ${MAX_NOT_AUDITED}). Audit the route instead of raising the cap.`,
    );
  }

  return { ok: errors.length === 0, auditedCount, notAuditedCount, errors };
}

if (require.main === module) {
  const result = checkAuditCoverage();
  if (!result.ok) {
    for (const err of result.errors) console.error(`ERROR: ${err}`);
    process.exit(1);
  }
  console.log(
    JSON.stringify({
      status: "pass",
      auditedCount: result.auditedCount,
      notAuditedCount: result.notAuditedCount,
      ceiling: MAX_NOT_AUDITED,
    }),
  );
}

module.exports = { checkAuditCoverage };
