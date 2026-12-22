// Hivra agent templates — public shared view by share_token (GET).
//
// Wave 5.2. Anyone with the link (a 48-hex share_token) can read a shared
// template's identity to preview + "use this template" (fork on launch). This
// read is intentionally UNAUTHENTICATED: the unguessable share_token IS the
// capability, so a logged-out recipient of a share link can view it (the whole
// point of a public share). getPublicTemplateByShareToken only ever resolves a
// link|public template by its token, strips the owner's free-text `context`,
// returns a key-free llm_config, and exposes no owner identity/PII — so there is
// nothing private to leak. Private/revoked templates have no token (and are
// rejected as defense-in-depth) so they remain unreachable. The launch (fork)
// action stays auth-gated downstream — only this read is public.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest, NextResponse } from "next/server";

import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { retryAfterSeconds } from "@/lib/authenticated-rate-limit";
import { getPublicTemplateByShareToken } from "@/lib/hivra/agent-templates";
import { enforceRateLimit, getIP } from "@/lib/rate-limit";

const SHARED_TEMPLATE_READ_RATE_LIMIT = { limit: 60, windowMs: 60_000 };

function withNoStore(response: NextResponse, extraHeaders?: Record<string, string>): NextResponse {
  response.headers.set("Cache-Control", "no-store");
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      response.headers.set(k, v);
    }
  }
  return response;
}

export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  try {
    const rl = enforceRateLimit(`shared_template_read:${getIP(req)}`, SHARED_TEMPLATE_READ_RATE_LIMIT);
    if (!rl.success) {
      return withNoStore(apiError("Too Many Requests", 429), {
        "Retry-After": String(retryAfterSeconds(rl.retryAfterMs)),
      });
    }

    const { token } = await params;

    // No session required: the share_token is the access capability and the
    // response carries no private/owner data (see getPublicTemplateByShareToken).
    const template = await getPublicTemplateByShareToken(token);
    if (!template) return withNoStore(apiError("Template not found", 404));
    return withNoStore(apiSuccess({ template }));
  } catch (err) {
    return withNoStore(handleApiError(err));
  }
}
