export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;
export const maxDuration = 30;

import type { NextRequest } from "next/server";
import {
  handleCreateAccessGrantRoute,
  handleListAccessGrantsRoute,
} from "@/lib/security/encrypted-sandboxes/route-handlers";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return handleListAccessGrantsRoute(request, id, {}, "computer");
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  return handleCreateAccessGrantRoute(request, id, {}, "computer");
}
