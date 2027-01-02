export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import { NextRequest } from "next/server";
import { hasStrictJsonContentType, readBoundedJson } from "@/app/api/infrastructure/connections/request-security";
import { remoteDesktopResponse } from "@/app/api/remote-desktop/session-response";
import { exchangeWorkspaceSession, WorkspaceExchange } from "@/lib/hivra/workspace-session-broker";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";
import {
  extractOpenIdFromHeaders,
  resolveOpenId,
  scheduleWorkspaceOpenSpan,
} from "@/lib/telemetry/workspace-open-latency";

export async function POST(request: NextRequest) {
  const startedAt = Date.now();
  // Only the guest broker may exchange. A dashboard or guest document must
  // never receive the resulting control-plane session bearer directly.
  if (request.nextUrl.search || ["origin", "sec-fetch-site", "cookie", "authorization"].some(name => request.headers.has(name))) {
    return remoteDesktopResponse({ success: false }, 403);
  }
  if (!enforceRateLimit(`workspace_exchange:${getIP(request)}`, { limit: 60, windowMs: 60_000 }).success) {
    return remoteDesktopResponse({ success: false }, 429);
  }
  if (!hasStrictJsonContentType(request) || request.headers.has("content-encoding")) return remoteDesktopResponse({ success: false }, 415);
  const body = await readBoundedJson(request, 2048, 5000);
  if (!body.ok) return remoteDesktopResponse({ success: false }, body.reason === "too_large" ? 413 : body.reason === "timeout" ? 408 : 400);
  const parsed = WorkspaceExchange.safeParse(body.body);
  if (!parsed.success) return remoteDesktopResponse({ success: false }, 400);
  const result = await exchangeWorkspaceSession(parsed.data);
  if (!result.ok) return remoteDesktopResponse({ success: false }, 403);
  // Guest broker exchanges do not carry browser headers; consumers stitch
  // broker_exchange to browser broker_issue via detail->>'session_id' when
  // x-hivra-open-id is absent.
  const openId = resolveOpenId(extractOpenIdFromHeaders(request.headers), result.grant.sessionId);
  scheduleWorkspaceOpenSpan({
    openId,
    resourceKind: "hivra_agent",
    resourceId: result.grant.computerId,
    stage: "broker_exchange",
    outcome: "ok",
    durationMs: Date.now() - startedAt,
    source: "api-workspace-sessions-exchange",
    detail: {
      broker: "workspace",
      surface: result.grant.surface,
      session_id: result.grant.sessionId,
    },
  });
  return remoteDesktopResponse({ success: true, data: result.grant }, 200);
}
