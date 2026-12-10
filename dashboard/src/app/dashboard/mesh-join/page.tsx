import { auth } from "@clerk/nextjs/server";
import { supabaseAdmin } from "@/lib/supabase";
import { lookupMeshJoinRequestByCode } from "@/lib/agent-network/mesh-store";
import { MeshJoinClient, type JoinPreview } from "./MeshJoinClient";

export const dynamic = "force-dynamic";

export default async function MeshJoinPage({
  searchParams,
}: {
  searchParams: Promise<{ code?: string }>;
}) {
  await auth.protect();
  const params = await searchParams;
  const rawCode = typeof params?.code === "string" ? params.code.trim().toUpperCase() : "";
  let initialPreview: JoinPreview | null = null;
  let initialError: string | null = null;

  if (rawCode.replace(/[^A-Za-z0-9]/g, "").length === 8 && supabaseAdmin) {
    try {
      const found = await lookupMeshJoinRequestByCode(supabaseAdmin, rawCode);
      if (found) {
        initialPreview = {
          requestId: found.requestId,
          userCode: found.userCode,
          name: found.name,
          agentType: found.runtime || "custom",
          alias: found.alias,
          location: found.location,
          status: found.status,
          expiresAt: found.expiresAt,
        };
      } else {
        initialError = "Could not find this join code.";
      }
    } catch {
      initialError = "Could not load join request details.";
    }
  }

  return (
    <MeshJoinClient
      initialCode={rawCode}
      initialPreview={initialPreview}
      initialError={initialError}
    />
  );
}
