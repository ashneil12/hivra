import { NextRequest, NextResponse } from "next/server";
import { auth, currentUser } from "@clerk/nextjs/server";

import { isOpsAdminUser, verifiedPrimaryEmailOf } from "@/lib/ops-access";
import { fetchCatalogHealthReport, parseCatalogHealthWindow } from "@/lib/ops-catalog-health";
import { supabaseAdmin } from "@/lib/supabase";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }
  const user = await currentUser();
  const userEmail = verifiedPrimaryEmailOf(user);
  if (!isOpsAdminUser({ userId: userId || user?.id || null, email: userEmail })) {
    return NextResponse.json({ ok: false, error: "Admin access required." }, { status: 403 });
  }
  if (!supabaseAdmin) {
    return NextResponse.json({ ok: false, error: "Database unavailable." }, { status: 503 });
  }

  const windowParam = request.nextUrl.searchParams.get("window");
  const window = parseCatalogHealthWindow(windowParam);
  const { report, error } = await fetchCatalogHealthReport(window);
  if (error || !report) {
    return NextResponse.json({ ok: false, error: error ?? "Failed to build report." }, { status: 500 });
  }

  return NextResponse.json(
    { ok: true, report },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
