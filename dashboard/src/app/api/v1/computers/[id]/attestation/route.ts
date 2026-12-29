export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import type { NextRequest } from "next/server";
import { handleReadAttestationRoute } from "@/lib/security/encrypted-sandboxes/route-handlers";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return handleReadAttestationRoute(request, id, {}, "computer");
}
