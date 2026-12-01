import { NextResponse } from "next/server";
import { auth, currentUser } from "@clerk/nextjs/server";

import { isOpsAdminUser, verifiedPrimaryEmailOf } from "@/lib/ops-access";
import { evaluateFlagHealth } from "@/lib/ops/flag-health";

export const dynamic = "force-dynamic";

export async function GET() {
  const { userId } = await auth();
  if (!userId) {
    return NextResponse.json({ ok: false, error: "Authentication required." }, { status: 401 });
  }
  const user = await currentUser();
  const userEmail = verifiedPrimaryEmailOf(user);
  if (!isOpsAdminUser({ userId: userId || user?.id || null, email: userEmail })) {
    return NextResponse.json({ ok: false, error: "Admin access required." }, { status: 403 });
  }

  return NextResponse.json(
    { ok: true, report: evaluateFlagHealth(process.env) },
    {
      status: 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
