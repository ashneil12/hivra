// Public /preflight.sh: strictly read-only environment readiness check for
// AI coding agents (Claude Code, Codex). Never reads secrets or .env contents.

import type { NextRequest } from "next/server";
import { buildPreflightScript } from "@/lib/tools/agent-preflight";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  const body = buildPreflightScript(request.nextUrl.origin);
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=3600",
    },
  });
}
