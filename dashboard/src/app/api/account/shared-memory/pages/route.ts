export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  detectSensitiveMemoryContent,
  slugifyMemoryTitle,
} from "@/lib/agent-network/brain-markdown";
import {
  generateTextEmbedding,
  resolveOrgEmbeddingRuntimeConfig,
} from "@/lib/agent-network/brain-embeddings";
import {
  getOrgBrainConfig,
  listBrainPages,
  putBrainPage,
  searchBrainPages,
  upsertBrainPageEmbedding,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolvePersonalOrgSources(orgId: string, explicitSource?: string | null): Promise<string[]> {
  if (explicitSource && explicitSource.trim()) {
    return [explicitSource.trim()];
  }
  const sources = ["org"];
  if (!supabaseAdmin) return sources;
  const { data: principals, error: principalsError } = await supabaseAdmin
    .from("hivra_principals")
    .select("id")
    .eq("org_id", orgId);
  if (principalsError) {
    throw new Error("Failed to resolve organization memory sources.");
  }
  if (Array.isArray(principals)) {
    for (const p of principals) {
      if (typeof p?.id === "string" && p.id) {
        sources.push(`agent/${p.id}`);
      }
    }
  }
  return sources;
}

export async function GET(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) {
      return apiSuccess({ pages: [], query: null });
    }

    const orgId = String(org.id);
    const searchParams = req.nextUrl.searchParams;
    const q = searchParams.get("q")?.trim() ?? "";
    const sourceParam = searchParams.get("source");
    const tag = searchParams.get("tag")?.trim() || null;
    const pinnedOnly = searchParams.get("pinnedOnly") === "true";
    const includeArchived = searchParams.get("includeArchived") === "true";
    const rawLimit = searchParams.get("limit");
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 200
        ? parsedLimit
        : undefined;

    const sources = await resolvePersonalOrgSources(orgId, sourceParam);

    if (q) {
      const hits = await searchBrainPages(supabaseAdmin, {
        orgId,
        sources,
        query: q,
        limit,
      });
      return apiSuccess({ pages: hits, query: q });
    }

    const pages = await listBrainPages(supabaseAdmin, {
      orgId,
      sources,
      tag,
      pinnedOnly,
      includeArchived,
      limit,
    });
    return apiSuccess({ pages, query: null });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Invalid JSON body", 400);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return apiError("Request body must be a JSON object", 400);
    }

    const record = body as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const bodyMd =
      typeof record.bodyMd === "string"
        ? record.bodyMd
        : typeof record.content === "string"
          ? record.content
          : "";

    if (!title || !bodyMd.trim()) {
      return apiError("`title` and `bodyMd` (or `content`) are required", 400);
    }

    const sensitive = detectSensitiveMemoryContent(`${title}\n${bodyMd}`);
    if (!sensitive.ok) {
      return apiError(sensitive.message, 422, undefined, { kind: sensitive.kind });
    }

    const { data: org, error: orgError } = await supabaseAdmin
      .from("hivra_orgs")
      .select("id")
      .eq("kind", "personal")
      .eq("personal_owner_user_id", userId)
      .maybeSingle();

    if (orgError) return apiError("Failed to look up personal organization", 500);
    if (!org?.id) {
      return apiError("Enable Shared Memory before creating pages.", 404);
    }

    const orgId = String(org.id);
    const brainConfig = await getOrgBrainConfig(supabaseAdmin, orgId);
    if (!brainConfig?.sharedMemoryOptedInAt || brainConfig.sharedMemoryOptedOutAt) {
      return apiError("Enable Shared Memory before creating pages.", 409);
    }

    const source =
      typeof record.source === "string" && record.source.trim()
        ? record.source.trim()
        : "org";
    if (source !== "org") {
      const match = /^agent\/(.+)$/.exec(source);
      if (!match || !UUID_RE.test(match[1])) {
        return apiError("Invalid `source`. Expected 'org' or 'agent/<principalId>'.", 400);
      }
      const { data: ownedPrincipal, error: principalErr } = await supabaseAdmin
        .from("hivra_principals")
        .select("id")
        .eq("org_id", orgId)
        .eq("id", match[1])
        .maybeSingle();
      if (principalErr) {
        return apiError("Failed to verify page source principal", 500);
      }
      if (!ownedPrincipal) {
        return apiError("Target agent principal not found.", 404);
      }
    }
    const slug = slugifyMemoryTitle(
      typeof record.slug === "string" && record.slug.trim() ? record.slug.trim() : title
    );
    const pageType =
      typeof record.pageType === "string" && record.pageType.trim()
        ? record.pageType.trim()
        : "note";
    const tags = Array.isArray(record.tags)
      ? record.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const pinned = record.pinned === true;
    const mode = record.mode === "append" ? "append" : "replace";
    const changeReason =
      typeof record.changeReason === "string" && record.changeReason.trim()
        ? record.changeReason.trim()
        : null;

    const page = await putBrainPage(supabaseAdmin, {
      orgId,
      source,
      slug,
      title,
      bodyMd,
      pageType,
      tags,
      pinned,
      mode,
      changeReason,
      actorUserId: userId,
    });

    if (
      typeof generateTextEmbedding === "function" &&
      typeof upsertBrainPageEmbedding === "function"
    ) {
      try {
        const embeddingOverride =
          typeof resolveOrgEmbeddingRuntimeConfig === "function"
            ? await resolveOrgEmbeddingRuntimeConfig(supabaseAdmin, orgId, {
                allowLoopback: isLocalAuthMode(),
              }).catch(() => null)
            : null;
        const embedding = await generateTextEmbedding(
          `${page.title}\n${page.bodyMd}`,
          embeddingOverride,
        );
        await upsertBrainPageEmbedding(supabaseAdmin, {
          orgId,
          pageId: page.id,
          model: embedding.model,
          embedding: embedding.vector,
        });
      } catch {
        // Best-effort embedding indexing; page write already succeeded.
      }
    }

    return apiSuccess({ page }, 201);
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
