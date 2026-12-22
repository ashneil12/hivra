import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { NextRequest } from "next/server";

jest.mock("@/lib/agent-network/brain-token", () => ({
  extractBearerBrainToken: jest.fn(),
  verifyBrainAccessToken: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-store", () => ({
  authorizeMeshAction: jest.fn(),
  lookupMeshJoinRequestByCode: jest.fn(),
}));
jest.mock("@/lib/agent-network/mesh-conversations-store", () => ({
  upsertMeshConversation: jest.fn(),
}));
jest.mock("@/lib/agent-network/store", () => ({
  AgentNetworkError: jest.requireActual("@/lib/agent-network/store").AgentNetworkError,
  createSupabaseAuthzStore: jest.fn(() => ({})),
}));
jest.mock("@/lib/infrastructure/cli-auth", () => {
  const actual = jest.requireActual("@/lib/infrastructure/cli-auth");
  return {
    ...actual,
    resolveHubUserId: jest.fn(),
  };
});
jest.mock("@/lib/supabase", () => ({
  supabaseAdmin: {},
}));

import { POST as syncConversations } from "../mesh/conversations/sync/route";
import { GET as getJoinByCode } from "../mesh/join-requests/by-code/[code]/route";
import { extractBearerBrainToken, verifyBrainAccessToken } from "@/lib/agent-network/brain-token";
import { authorizeMeshAction, lookupMeshJoinRequestByCode } from "@/lib/agent-network/mesh-store";
import { upsertMeshConversation } from "@/lib/agent-network/mesh-conversations-store";
import { resolveHubUserId } from "@/lib/infrastructure/cli-auth";
import { resetRateLimitStoreForTest } from "@/lib/rate-limit";

const DASHBOARD_ROOT = path.resolve(__dirname, "../../../../..");
const GUARDED_API_ROOTS = [
  path.join(DASHBOARD_ROOT, "src/app/api/agent-network"),
  path.join(DASHBOARD_ROOT, "src/app/api/activity"),
];
const MAX_ALLOWED_DURATION_SECONDS = 60;
const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const RATE_LIMIT_CALLEES = new Set([
  "enforceRateLimit",
  "enforceAuthenticatedRouteRateLimit",
  "reserveAuthenticatedRouteRateLimit",
]);

function collectRouteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectRouteFiles(fullPath));
    } else if (entry.isFile() && entry.name === "route.ts") {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isExported(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  const mods = ts.getModifiers(node);
  return Boolean(mods?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function parseRouteAst(filePath: string) {
  const src = fs.readFileSync(filePath, "utf8");
  const sf = ts.createSourceFile(filePath, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

  const maxDurationValues: number[] = [];
  const localFunctions = new Map<string, ts.Node>();
  const exportedHandlers = new Map<string, ts.Node>();

  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      const name = stmt.name.text;
      localFunctions.set(name, stmt);
      if (isExported(stmt) && HTTP_METHODS.has(name)) {
        exportedHandlers.set(name, stmt);
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exported = isExported(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const name = decl.name.text;
        localFunctions.set(name, decl.initializer);
        if (exported && name === "maxDuration" && ts.isNumericLiteral(decl.initializer)) {
          maxDurationValues.push(Number(decl.initializer.text));
        }
        if (exported && HTTP_METHODS.has(name)) {
          exportedHandlers.set(name, decl.initializer);
        }
      }
    } else if (ts.isExportDeclaration(stmt) && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const spec of stmt.exportClause.elements) {
        const exportedName = spec.name.text;
        const localName = (spec.propertyName ?? spec.name).text;
        if (HTTP_METHODS.has(exportedName)) {
          const target = localFunctions.get(localName);
          if (target) exportedHandlers.set(exportedName, target);
        }
      }
    }
  }

  function nodeCallsRateLimiter(root: ts.Node, visited = new Set<string>()): boolean {
    let found = false;
    function walk(node: ts.Node) {
      if (found) return;
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        let calleeName: string | null = null;
        if (ts.isIdentifier(expr)) {
          calleeName = expr.text;
        } else if (ts.isPropertyAccessExpression(expr)) {
          calleeName = expr.name.text;
        }
        if (calleeName && RATE_LIMIT_CALLEES.has(calleeName)) {
          found = true;
          return;
        }
        if (calleeName && localFunctions.has(calleeName) && !visited.has(calleeName)) {
          visited.add(calleeName);
          if (nodeCallsRateLimiter(localFunctions.get(calleeName)!, visited)) {
            found = true;
            return;
          }
        }
      }
      ts.forEachChild(node, walk);
    }
    walk(root);
    return found;
  }

  return { maxDurationValues, exportedHandlers, nodeCallsRateLimiter };
}

describe("CI guardrail: /api/agent-network/** and /api/activity/** route bounds", () => {
  const routeFiles = GUARDED_API_ROOTS.flatMap(collectRouteFiles);

  beforeEach(() => {
    resetRateLimitStoreForTest();
  });

  afterEach(() => {
    resetRateLimitStoreForTest();
  });

  it("discovers all guarded agent-network and activity API routes", () => {
    expect(routeFiles.length).toBeGreaterThanOrEqual(23);
  });

  it("requires an explicit bounded exported maxDuration (1..60s) on every guarded route so none inherit Vercel's 300s default", () => {
    const violations: string[] = [];
    for (const file of routeFiles) {
      const rel = path.relative(DASHBOARD_ROOT, file);
      const { maxDurationValues } = parseRouteAst(file);
      if (maxDurationValues.length !== 1) {
        violations.push(`${rel}: expected exactly 1 exported numeric maxDuration, found ${maxDurationValues.length}`);
        continue;
      }
      const value = maxDurationValues[0];
      if (!Number.isFinite(value) || value < 1 || value > MAX_ALLOWED_DURATION_SECONDS) {
        violations.push(`${rel}: maxDuration=${value} must be between 1 and ${MAX_ALLOWED_DURATION_SECONDS}s`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("requires every individual exported HTTP handler in every guarded route to invoke a rate limiter", () => {
    const violations: string[] = [];
    for (const file of routeFiles) {
      const rel = path.relative(DASHBOARD_ROOT, file);
      const { exportedHandlers, nodeCallsRateLimiter } = parseRouteAst(file);
      if (exportedHandlers.size === 0) {
        violations.push(`${rel}: exports no HTTP handlers`);
        continue;
      }
      for (const [method, handlerNode] of exportedHandlers.entries()) {
        if (!nodeCallsRateLimiter(handlerNode)) {
          violations.push(`${rel}: exported handler ${method} does not call a rate limiter`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("enforces 429 + Retry-After on POST /mesh/conversations/sync before DB writes", async () => {
    jest.clearAllMocks();
    const orgId = "00000000-0000-4000-8000-000000000071";
    const principalId = "00000000-0000-4000-8000-000000000072";
    (extractBearerBrainToken as jest.Mock).mockReturnValue("tok");
    (verifyBrainAccessToken as jest.Mock).mockReturnValue({ ok: true, claims: { orgId, principalId } });
    (authorizeMeshAction as jest.Mock).mockResolvedValue({ allow: true, reason: "ok", orgKind: "personal" });
    (upsertMeshConversation as jest.Mock).mockResolvedValue({ conversationId: "conv-1" });

    let limited: Response | null = null;
    for (let i = 0; i < 185; i += 1) {
      const res = await syncConversations(
        new NextRequest("https://hivra.cloud/api/agent-network/mesh/conversations/sync", {
          method: "POST",
          body: JSON.stringify({ conversations: [{ conversation_id: "conv-1" }] }),
        }),
      );
      if (res.status === 429) {
        limited = res;
        break;
      }
    }
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(authorizeMeshAction).toHaveBeenCalledTimes(180);
  });

  it("enforces 429 + Retry-After on GET /mesh/join-requests/by-code/[code]", async () => {
    jest.clearAllMocks();
    (resolveHubUserId as jest.Mock).mockResolvedValue({ userId: "user_guard_rate_test", authMethod: "session" });
    (lookupMeshJoinRequestByCode as jest.Mock).mockResolvedValue({ requestId: "req-1", code: "ABCD-1234" });

    let limited: Response | null = null;
    for (let i = 0; i < 35; i += 1) {
      const res = await getJoinByCode(
        new NextRequest("https://hivra.cloud/api/agent-network/mesh/join-requests/by-code/ABCD-1234"),
        { params: Promise.resolve({ code: "ABCD-1234" }) },
      );
      if (res.status === 429) {
        limited = res;
        break;
      }
    }
    expect(limited?.status).toBe(429);
    expect(Number(limited?.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
    expect(lookupMeshJoinRequestByCode).toHaveBeenCalledTimes(30);
  });
});
