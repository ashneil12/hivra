import { NextResponse } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isLocalAuthMode } from "@/lib/self-host/config";
import { readLocalAvatar } from "@/lib/self-host/local-avatars";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  context: { params: Promise<{ filename: string }> },
) {
  if (!isLocalAuthMode()) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { filename } = await context.params;
  const avatar = await readLocalAvatar(filename);
  if (!avatar) {
    return NextResponse.json({ error: "Avatar not found" }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(avatar.buffer), {
    status: 200,
    headers: {
      "Content-Type": avatar.mimeType,
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, max-age=3600",
    },
  });
}
