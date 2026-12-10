import type { SupabaseClient } from "@supabase/supabase-js";

import { generateTextEmbedding, resolveOrgEmbeddingRuntimeConfig } from "./brain-embeddings";
import { searchBrainPages, searchBrainPagesHybrid } from "./brain-store";
import type { BrainRecallScope, BrainSearchHit } from "./brain-types";
import { detectExplicitProjectMention, normalizeProjectSlug } from "./project-scope";

export async function runProjectScopedRecall(
  db: SupabaseClient,
  input: {
    orgId: string;
    sources: string[];
    query: string;
    limit?: number;
    project?: string | null;
    scope?: BrainRecallScope;
    allowLoopback: boolean;
  },
): Promise<BrainSearchHit[]> {
  const scope: BrainRecallScope = input.scope ?? "auto";
  let targetProject = normalizeProjectSlug(input.project);
  if (scope === "auto" && input.sources.length > 0) {
    try {
      const { data: projRows } = await db
        .from("hivra_brain_pages")
        .select("project_slug")
        .eq("org_id", input.orgId)
        .eq("status", "active")
        .eq("memory_scope", "project")
        .in("source", [...input.sources])
        .not("project_slug", "is", null)
        .order("updated_at", { ascending: false })
        .limit(200);
      const known = Array.isArray(projRows)
        ? projRows.map((r) => (r as { project_slug?: string | null }).project_slug)
        : [];
      const mentioned = detectExplicitProjectMention(input.query, known);
      if (mentioned && mentioned !== targetProject) {
        targetProject = mentioned;
      }
    } catch {
      // Best-effort project mention detection
    }
  }
  let queryVector: number[] | null = null;
  try {
    const embOverride = await resolveOrgEmbeddingRuntimeConfig(db, input.orgId, {
      allowLoopback: input.allowLoopback,
    }).catch(() => null);
    const { vector } = await generateTextEmbedding(input.query, embOverride);
    queryVector = vector;
  } catch {
    queryVector = null;
  }
  try {
    return await searchBrainPagesHybrid(db, {
      orgId: input.orgId,
      sources: input.sources,
      query: input.query,
      queryEmbedding: queryVector,
      limit: input.limit,
      projectSlug: targetProject,
      scope,
    });
  } catch {
    return searchBrainPages(db, {
      orgId: input.orgId,
      sources: input.sources,
      query: input.query,
      limit: input.limit,
    });
  }
}
