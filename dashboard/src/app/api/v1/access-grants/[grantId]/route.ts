export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import type { NextRequest } from "next/server";
import { handleRevokeAccessGrantRoute } from "@/lib/security/encrypted-sandboxes/route-handlers";

export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ grantId: string }> },
) {
  const { grantId } = await params;
  return handleRevokeAccessGrantRoute(request, grantId);
}
