export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const revalidate = 0;

import type { NextRequest } from "next/server";
import { auth } from "@clerk/nextjs/server";

import { isSameOriginMutationRequest } from "@/app/api/infrastructure/connections/request-security";
import {
  generateTextEmbedding,
  resolveOrgEmbeddingRuntimeConfig,
} from "@/lib/agent-network/brain-embeddings";
import {
  IMPORT_PROVIDERS,
  isImportProvider,
  parseExternalMemoryImport,
} from "@/lib/agent-network/brain-importer";
import {
  getOrgBrainConfig,
  putBrainPage,
  upsertBrainPageEmbedding,
} from "@/lib/agent-network/brain-store";
import { AgentNetworkError } from "@/lib/agent-network/store";
import { apiError, apiSuccess, handleApiError } from "@/lib/api-response";
import { enforceAuthenticatedRouteRateLimit } from "@/lib/authenticated-rate-limit";
import { isLocalAuthMode } from "@/lib/self-host/config";
import { supabaseAdmin } from "@/lib/supabase";

const MAX_IMPORT_CHARS = 500_000;
const MAX_IMPORT_PAGES = 100;

async function resolveOptedInPersonalOrg(userId: string): Promise<{ orgId: string } | null> {
  if (!supabaseAdmin) return null;
  const { data: org, error: orgError } = await supabaseAdmin
    .from("hivra_orgs")
    .select("id")
    .eq("kind", "personal")
    .eq("personal_owner_user_id", userId)
    .maybeSingle();

  if (orgError) {
    throw new AgentNetworkError("Failed to look up personal organization", 500);
  }
  if (!org?.id) return null;

  const orgId = String(org.id);
  const config = await getOrgBrainConfig(supabaseAdmin, orgId);
  if (!config?.sharedMemoryOptedInAt || config.sharedMemoryOptedOutAt) {
    return null;
  }
  return { orgId };
}

export async function POST(req: NextRequest) {
  try {
    const { userId } = await auth();
    if (!userId) return apiError("Unauthorized", 401);
    if (!isSameOriginMutationRequest(req)) return apiError("Forbidden", 403);
    if (!supabaseAdmin) return apiError("Database not configured", 503);

    const rateLimitError = enforceAuthenticatedRouteRateLimit(req, {
      routeKey: "shared_memory_import",
      userId,
      limit: 10,
      windowMs: 60_000,
    });
    if (rateLimitError) return rateLimitError;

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
    if (!isImportProvider(record.provider)) {
      return apiError(
        `\`provider\` must be one of ${IMPORT_PROVIDERS.join(", ")}.`,
        400
      );
    }
    const provider = record.provider;

    if (typeof record.rawText !== "string" || !record.rawText.trim()) {
      return apiError("`rawText` is required and must be a non-empty string.", 400);
    }
    if (record.rawText.length > MAX_IMPORT_CHARS) {
      return apiError(
        `Import payload exceeds maximum length of ${MAX_IMPORT_CHARS} characters.`,
        413
      );
    }

    const dryRun = record.dryRun === true;
    const sourceLabel =
      typeof record.sourceLabel === "string" && record.sourceLabel.trim()
        ? record.sourceLabel.trim().slice(0, 120)
        : undefined;

    const optedInOrg = await resolveOptedInPersonalOrg(userId);
    if (!optedInOrg) {
      return apiError("Enable Shared Memory before importing memories.", 400);
    }
    const { orgId } = optedInOrg;

    const parsed = parseExternalMemoryImport({
      provider,
      rawText: record.rawText,
      sourceLabel,
    });

    if (parsed.pages.length > MAX_IMPORT_PAGES) {
      return apiError(
        `Import produced ${parsed.pages.length} pages, which exceeds the maximum of ${MAX_IMPORT_PAGES} pages per import.`,
        413,
      );
    }

    if (dryRun) {
      return apiSuccess({
        dryRun: true,
        importedCount: 0,
        pages: parsed.pages,
        skippedSensitive: parsed.skippedSensitive,
      });
    }

    const embeddingOverride =
      typeof resolveOrgEmbeddingRuntimeConfig === "function"
        ? await resolveOrgEmbeddingRuntimeConfig(supabaseAdmin, orgId, {
            allowLoopback: isLocalAuthMode(),
          }).catch(() => null)
        : null;

    const savedPages = [];
    for (const candidate of parsed.pages) {
      const saved = await putBrainPage(supabaseAdmin, {
        orgId,
        source: "org",
        slug: candidate.slug,
        title: candidate.title,
        bodyMd: candidate.bodyMd,
        pageType: candidate.pageType,
        tags: candidate.tags,
        pinned: false,
        mode: "replace",
        changeReason: `Imported from ${provider}`,
        actorUserId: userId,
      });

      try {
        const embedding = await generateTextEmbedding(
          `${candidate.title}\n${candidate.bodyMd}`,
          embeddingOverride,
        );
        await upsertBrainPageEmbedding(supabaseAdmin, {
          orgId,
          pageId: saved.id,
          model: embedding.model,
          embedding: embedding.vector,
        });
      } catch {
        // Best-effort embedding indexing; page write already succeeded.
      }

      savedPages.push(saved);
    }

    return apiSuccess({
      dryRun: false,
      importedCount: savedPages.length,
      pages: savedPages,
      skippedSensitive: parsed.skippedSensitive,
    });
  } catch (err) {
    if (err instanceof AgentNetworkError) {
      return apiError(err.message, err.status);
    }
    return handleApiError(err);
  }
}
