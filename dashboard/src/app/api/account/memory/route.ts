// Account-level shared memory (Wave 5.1) — read + write the user-controlled
// blob that is folded read-only into every NEW Hivra box's USER.md at bootstrap.
//
// GET  → { content }   the caller's current shared memory ("" if none)
// PUT  → { content }   upsert the blob (trimmed + clamped server-side), echo it back
// POST → identical to PUT (clients that can't easily send PUT)
//
// Clerk-authed and account-scoped (keyed on userId); all storage goes through
// the server-only account-memory lib (supabaseAdmin). This is orthogonal to the
// per-instance BYO memory providers in lib/instance-settings.ts — do not touch
// those here.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { hasStrictJsonContentType, isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import { apiSuccess, apiError, handleApiError } from "@/lib/api-response";
import { getAccountMemoryStrict, setAccountMemory } from "@/lib/account-memory";

async function handleGET() {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    const content = await getAccountMemoryStrict(userId);
    return apiSuccess({ content });
  } catch (err) {
    return handleApiError(err);
  }
}

async function save(req: NextRequest) {
  const { userId } = await auth();
  if (!userId) return apiError("Unauthorized", 401);
  if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
  if (!hasStrictJsonContentType(req)) return apiError("Content-Type must be application/json.", 415);

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return apiError("Invalid JSON body", 400);
  }
  const content = (body as { content?: unknown })?.content;
  if (typeof content !== "string") {
    return apiError("`content` must be a string", 400);
  }

  const stored = await setAccountMemory(userId, content);
  return apiSuccess({ content: stored });
}

async function handlePUT(req: NextRequest) {
  try {
    return await save(req);
  } catch (err) {
    return handleApiError(err);
  }
}

async function handlePOST(req: NextRequest) {
  try {
    return await save(req);
  } catch (err) {
    return handleApiError(err);
  }
}

export async function GET() {
  const res = await handleGET();
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function PUT(request: NextRequest) {
  const res = await handlePUT(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export async function POST(request: NextRequest) {
  const res = await handlePOST(request);
  res.headers.set("Cache-Control", "no-store");
  return res;
}
