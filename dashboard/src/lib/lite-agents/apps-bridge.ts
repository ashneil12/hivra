import "server-only";

import {
  COMPOSIO_CONSUMER_KEY_HEADER,
  COMPOSIO_SURFACED_SLUGS,
  COMPOSIO_TOOL_ROUTER_URL,
  isComposioConnectFlagOn,
} from "@/lib/composio/config";
import {
  getUserComposioKey,
  initiateComposioConnection,
  listComposioConnectedApps,
} from "@/lib/composio/connect";
import { parseComposioToolResult } from "@/lib/composio/mcp-server";
import { log } from "@/lib/logger";

const TOOLKIT_SLUG_PATTERN = /^[a-z0-9_]{1,64}$/;
const TOOL_SLUG_PATTERN = /^[A-Z0-9_]{2,120}$/;
const APPS_TIMEOUT_MS = 20_000;
const MAX_OUTPUT_CHARS = 10_000;
const MAX_SEARCH_TOOLS = 8;
const MAX_QUERY_CHARS = 400;

export interface LiteAppsBridgeDeps {
  fetchFn: typeof fetch;
  getKey: typeof getUserComposioKey;
  listConnected: typeof listComposioConnectedApps;
  initiateConnect: typeof initiateComposioConnection;
  isEnabled: typeof isComposioConnectFlagOn;
}

function defaultDeps(overrides: Partial<LiteAppsBridgeDeps> = {}): LiteAppsBridgeDeps {
  return {
    fetchFn: fetch,
    getKey: getUserComposioKey,
    listConnected: listComposioConnectedApps,
    initiateConnect: initiateComposioConnection,
    isEnabled: isComposioConnectFlagOn,
    ...overrides,
  };
}

export function normalizeToolkitSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toLowerCase();
  return TOOLKIT_SLUG_PATTERN.test(slug) ? slug : null;
}

export function normalizeToolSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const slug = raw.trim().toUpperCase();
  return TOOL_SLUG_PATTERN.test(slug) ? slug : null;
}

function truncateText(text: string, maxChars = MAX_OUTPUT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return { text: `${text.slice(0, maxChars)}\n...[truncated]`, truncated: true };
}

async function callComposioToolRouter(
  apiKey: string,
  toolName: string,
  args: Record<string, unknown>,
  fetchFn: typeof fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; status: number; error: string }> {
  try {
    const res = await fetchFn(COMPOSIO_TOOL_ROUTER_URL, {
      method: "POST",
      headers: {
        [COMPOSIO_CONSUMER_KEY_HEADER]: apiKey,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(APPS_TIMEOUT_MS),
    });
    if (res.status === 401 || res.status === 403) {
      return { ok: false, status: 401, error: "composio_key_rejected" };
    }
    if (!res.ok) {
      return { ok: false, status: 502, error: "composio_upstream_failed" };
    }
    const rawText = (await res.text().catch(() => "")) || "";
    const jsonRpcErr = extractJsonRpcError(rawText);
    if (jsonRpcErr) {
      return { ok: false, status: 502, error: jsonRpcErr };
    }
    const parsed = parseComposioToolResult(rawText);
    if (parsed !== null) {
      return { ok: true, data: parsed };
    }
    return { ok: true, data: truncateText(rawText.trim()).text };
  } catch (error) {
    log.warn("Composio Tool Router call failed", { source: "lite_apps_bridge", toolName }, error);
    return { ok: false, status: 502, error: "composio_upstream_failed" };
  }
}

function extractJsonRpcError(rawText: string): string | null {
  const candidates: string[] = [rawText.trim()];
  for (const line of rawText.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const rest = line.slice(5).trim();
      if (rest) candidates.push(rest);
    }
  }
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const frame = JSON.parse(candidate) as {
        error?: { message?: unknown; code?: unknown };
        result?: { isError?: unknown; content?: Array<{ text?: unknown }> };
      };
      if (frame?.error) {
        const msg = typeof frame.error.message === "string" && frame.error.message.trim()
          ? frame.error.message.trim().slice(0, 240)
          : "composio_rpc_error";
        return msg;
      }
      if (frame?.result?.isError === true) {
        const errText = Array.isArray(frame.result.content)
          ? frame.result.content
              .map((c) => (typeof c?.text === "string" ? c.text : ""))
              .filter(Boolean)
              .join(" ")
              .trim()
          : "";
        return errText ? errText.slice(0, 240) : "composio_tool_error";
      }
    } catch {
      continue;
    }
  }
  return null;
}

export type LiteAppsStatusResult = {
  ok: true;
  enabled: boolean;
  hasKey: boolean;
  connectedApps: string[];
  statusUnavailable?: boolean;
};

export async function getLiteUserAppsStatus(
  userId: string,
  extraSlugs?: readonly string[],
  overrides: Partial<LiteAppsBridgeDeps> = {},
): Promise<LiteAppsStatusResult> {
  const deps = defaultDeps(overrides);
  if (!deps.isEnabled()) {
    return { ok: true, enabled: false, hasKey: false, connectedApps: [] };
  }
  const key = await deps.getKey(userId);
  if (!key) {
    return { ok: true, enabled: true, hasKey: false, connectedApps: [] };
  }
  const validExtra = (extraSlugs ?? [])
    .map((s) => normalizeToolkitSlug(s))
    .filter((s): s is string => s !== null);
  const querySlugs = Array.from(new Set([...COMPOSIO_SURFACED_SLUGS, ...validExtra])).slice(0, 50);
  const connected = await deps.listConnected(userId, querySlugs);
  if (connected === null) {
    return {
      ok: true,
      enabled: true,
      hasKey: true,
      connectedApps: [],
      statusUnavailable: true,
    };
  }
  return {
    ok: true,
    enabled: true,
    hasKey: true,
    connectedApps: connected,
  };
}

export type LiteAppsSearchResult =
  | {
      ok: true;
      tools: Array<{
        slug: string;
        toolkit?: string;
        description?: string;
        inputSchema?: unknown;
      }>;
      connectedToolkits: string[];
      rawSummary?: string;
    }
  | { ok: false; status: 400 | 401 | 501 | 502; error: string; needsComposioKey?: boolean };

function extractSearchTools(payload: unknown): {
  tools: Array<{ slug: string; toolkit?: string; description?: string; inputSchema?: unknown }>;
  connectedToolkits: string[];
} {
  const tools: Array<{ slug: string; toolkit?: string; description?: string; inputSchema?: unknown }> = [];
  const connectedSet = new Set<string>();
  const seen = new Set<string>();

  const visit = (node: unknown, depth: number) => {
    if (!node || typeof node !== "object" || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    const rawSlug = rec.tool_slug ?? rec.slug ?? rec.name;
    const slug = typeof rawSlug === "string" ? normalizeToolSlug(rawSlug) : null;
    if (slug && !seen.has(slug) && (typeof rec.description === "string" || rec.input_schema || rec.parameters)) {
      seen.add(slug);
      const tk =
        typeof rec.toolkit === "string"
          ? rec.toolkit.toLowerCase()
          : typeof rec.app_name === "string"
            ? rec.app_name.toLowerCase()
            : undefined;
      if (tools.length < MAX_SEARCH_TOOLS) {
        tools.push({
          slug,
          ...(tk ? { toolkit: tk } : {}),
          ...(typeof rec.description === "string" ? { description: rec.description.slice(0, 260) } : {}),
          ...(rec.input_schema && typeof rec.input_schema === "object"
            ? { inputSchema: rec.input_schema }
            : rec.parameters && typeof rec.parameters === "object"
              ? { inputSchema: rec.parameters }
              : {}),
        });
      }
    }
    if (rec.toolkit_connection_statuses && typeof rec.toolkit_connection_statuses === "object") {
      for (const [k, v] of Object.entries(rec.toolkit_connection_statuses as Record<string, unknown>)) {
        if (v === "active" || (v && typeof v === "object" && (v as { status?: unknown }).status === "active")) {
          connectedSet.add(k.toLowerCase());
        }
      }
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === "object") visit(val, depth + 1);
    }
  };

  visit(payload, 0);
  return { tools, connectedToolkits: Array.from(connectedSet) };
}

export async function searchLiteComposioTools(
  userId: string,
  rawQuery: unknown,
  rawToolkits?: unknown,
  overrides: Partial<LiteAppsBridgeDeps> = {},
): Promise<LiteAppsSearchResult> {
  const deps = defaultDeps(overrides);
  if (!deps.isEnabled()) return { ok: false, status: 501, error: "composio_disabled" };
  const query = typeof rawQuery === "string" ? rawQuery.trim().slice(0, MAX_QUERY_CHARS) : "";
  if (!query) return { ok: false, status: 400, error: "query_required" };

  const key = await deps.getKey(userId);
  if (!key) {
    return { ok: false, status: 401, error: "composio_key_required", needsComposioKey: true };
  }

  const toolkits = Array.isArray(rawToolkits)
    ? rawToolkits.map((t) => normalizeToolkitSlug(t)).filter((t): t is string => t !== null).slice(0, 5)
    : [];

  const res = await callComposioToolRouter(
    key,
    "COMPOSIO_SEARCH_TOOLS",
    {
      queries: [{ use_case: query, ...(toolkits.length > 0 ? { known_fields: toolkits.join(", ") } : {}) }],
    },
    deps.fetchFn,
  );
  if (!res.ok) {
    return { ok: false, status: res.status as 401 | 502, error: res.error };
  }
  const extracted = extractSearchTools(res.data);
  if (extracted.tools.length === 0) {
    const serialized = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
    return {
      ok: true,
      tools: [],
      connectedToolkits: extracted.connectedToolkits,
      rawSummary: truncateText(serialized, 2400).text,
    };
  }
  return { ok: true, tools: extracted.tools, connectedToolkits: extracted.connectedToolkits };
}

export type LiteAppsExecuteResult =
  | { ok: true; toolSlug: string; output: string; truncated: boolean }
  | { ok: false; status: 400 | 401 | 501 | 502; error: string; needsComposioKey?: boolean };

export async function executeLiteComposioTool(
  userId: string,
  rawToolSlug: unknown,
  rawArgs: unknown,
  overrides: Partial<LiteAppsBridgeDeps> = {},
): Promise<LiteAppsExecuteResult> {
  const deps = defaultDeps(overrides);
  if (!deps.isEnabled()) return { ok: false, status: 501, error: "composio_disabled" };
  const toolSlug = normalizeToolSlug(rawToolSlug);
  if (!toolSlug) return { ok: false, status: 400, error: "invalid_tool_slug" };
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};

  const key = await deps.getKey(userId);
  if (!key) {
    return { ok: false, status: 401, error: "composio_key_required", needsComposioKey: true };
  }

  const res = await callComposioToolRouter(
    key,
    "COMPOSIO_MULTI_EXECUTE_TOOL",
    { tools: [{ tool_slug: toolSlug, arguments: args }] },
    deps.fetchFn,
  );
  if (!res.ok) {
    return { ok: false, status: res.status as 401 | 502, error: res.error };
  }
  const rawStr = typeof res.data === "string" ? res.data : JSON.stringify(res.data);
  const { text, truncated } = truncateText(rawStr);
  return { ok: true, toolSlug, output: text, truncated };
}

export type LiteAppsConnectResult =
  | { ok: true; toolkitSlug: string; redirectUrl: string }
  | { ok: false; status: 400 | 401 | 501 | 502; error: string; needsComposioKey?: boolean };

export async function requestLiteComposioConnectLink(
  userId: string,
  rawToolkitSlug: unknown,
  overrides: Partial<LiteAppsBridgeDeps> = {},
): Promise<LiteAppsConnectResult> {
  const deps = defaultDeps(overrides);
  if (!deps.isEnabled()) return { ok: false, status: 501, error: "composio_disabled" };
  const toolkitSlug = normalizeToolkitSlug(rawToolkitSlug);
  if (!toolkitSlug) return { ok: false, status: 400, error: "invalid_toolkit_slug" };

  const key = await deps.getKey(userId);
  if (!key) {
    return { ok: false, status: 401, error: "composio_key_required", needsComposioKey: true };
  }

  const res = await deps.initiateConnect(userId, toolkitSlug);
  if (!res.ok) {
    return { ok: false, status: 502, error: "composio_connect_failed" };
  }
  return { ok: true, toolkitSlug, redirectUrl: res.redirectUrl };
}
