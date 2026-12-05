import { NextResponse } from "next/server";

import { resolveAppBuildId } from "@/lib/pwa/app-build";

export const dynamic = "force-dynamic";

export async function GET() {
  return NextResponse.json(
    { buildId: resolveAppBuildId() },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate",
        "CDN-Cache-Control": "no-store",
        "Vercel-CDN-Cache-Control": "no-store",
      },
    },
  );
}
