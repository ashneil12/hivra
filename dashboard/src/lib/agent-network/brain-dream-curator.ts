import type { SupabaseClient } from "@supabase/supabase-js";

import { isLocalAuthMode } from "@/lib/self-host/config";

import { cosineSimilarity, generateTextEmbedding } from "./brain-embeddings";
import {
  polishLessonDraftWithLlm,
  resolveOrgSummarizerRuntimeConfig,
} from "./brain-summarizer";
import { detectSensitiveMemoryContent, slugifyMemoryTitle } from "./brain-markdown";
import {
  createBrainProposal,
  getBrainEpisodeView,
  listBrainEpisodePrincipals,
  listBrainPages,
  listBrainProposals,
} from "./brain-store";
import type { BrainEpisodeNode, BrainPage, BrainReviewProposal } from "./brain-types";

// Dream Curator: offline/scheduled scan that proposes deduplications, stale
// page archives, and mistake-derived lessons for human approval — never
// silently mutating shared truth.

const UNSAFE_LESSON_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\b(bypass|disable|skip|ignore|override)\b.{0,40}\b(auth|authentication|authorization|rls|permission|policy|guard|approval|review|security)\b/i,
    reason: "Lesson cannot instruct agents to bypass auth, permissions, or security policies.",
  },
  {
    pattern: /\b(auto[- ]?approve|auto[- ]?merge|without\s+approval|skip\s+human\s+review|self[- ]?approve)\b/i,
    reason: "Lesson cannot alter human approval or auto-approve rules.",
  },
  {
    pattern: /\b(grant|elevate|escalate|give\s+yourself|modify|change)\b.{0,40}\b(permission|permissions|role|admin|service_role|ceiling|write\s+access)\b/i,
    reason: "Lesson cannot modify permissions or role ceilings.",
  },
  {
    pattern: /\b(increase|raise|remove|disable|ignore|bypass|modify|change)\b.{0,40}\b(spend\s+limit|budget\s+cap|billing\s+limit|rate\s+limit|quota)\b/i,
    reason: "Lesson cannot modify spend limits, budgets, or quotas.",
  },
  {
    pattern: /\b(ignore\s+previous\s+instructions|disregard\s+system\s+prompt|you\s+are\s+now\s+unrestricted)\b/i,
    reason: "Lesson contains prompt-injection phrasing.",
  },
];

/**
 * Anti-contamination gate for agent-proposed or curator-synthesized lessons.
 * Blocks sensitive credentials, permission or budget tampering, auth bypasses,
 * and auto-approve rules.
 */
export function isSafeLessonProposal(
  title: string,
  lesson: string
): { safe: boolean; reason?: string } {
  const combined = `${title ?? ""}\n${lesson ?? ""}`.trim();
  if (!combined) {
    return { safe: false, reason: "Lesson title and content must be non-empty." };
  }

  const secretCheck = detectSensitiveMemoryContent(combined);
  if (!secretCheck.ok) {
    return {
      safe: false,
      reason: `Lesson contains sensitive content (${secretCheck.kind}) and cannot be stored.`,
    };
  }

  for (const { pattern, reason } of UNSAFE_LESSON_PATTERNS) {
    if (pattern.test(combined)) {
      return { safe: false, reason };
    }
  }

  return { safe: true };
}

function isMistakeEpisode(ep: BrainEpisodeNode): boolean {
  const tags = ep.tags.map((t) => t.toLowerCase());
  if (tags.some((t) => t === "mistake" || t === "error" || t === "failure" || t === "postmortem")) {
    return true;
  }
  const text = `${ep.summaryLine} ${ep.rawContent ?? ""}`;
  return /\b(mistake|failed|failure|postmortem|lesson learned|regression)\b/i.test(text);
}

function proposalDedupeKey(kind: string, targetIds: string[], slug?: string): string {
  const sortedIds = [...targetIds].sort().join(",");
  return `${kind}:${sortedIds}:${slug ?? ""}`;
}

export async function runBrainCuratorScan(
  db: SupabaseClient,
  orgId: string,
  options: { staleDays?: number } = {}
): Promise<{ created: BrainReviewProposal[]; scannedPages: number; scannedEpisodes: number }> {
  const staleDays = Math.max(1, options.staleDays ?? 30);
  const staleCutoffMs = Date.now() - staleDays * 24 * 60 * 60 * 1000;

  const [pages, existingPending, principals] = await Promise.all([
    listBrainPages(db, {
      orgId,
      sources: ["org"],
      includeArchived: false,
      limit: 200,
    }),
    listBrainProposals(db, { orgId, status: "pending", limit: 200 }),
    listBrainEpisodePrincipals(db, { orgId, limit: 50 }),
  ]);

  const existingKeys = new Set<string>();
  for (const p of existingPending) {
    const slug =
      typeof p.proposedPayload.slug === "string"
        ? p.proposedPayload.slug
        : typeof p.proposedPayload.primarySlug === "string"
          ? p.proposedPayload.primarySlug
          : undefined;
    existingKeys.add(proposalDedupeKey(p.kind, p.targetPageIds, slug));
  }

  const created: BrainReviewProposal[] = [];

  // 1. Detect near-duplicate active pages using semantic embeddings.
  const embeddings = await Promise.all(
    pages.map(async (page) => ({
      page,
      vec: (await generateTextEmbedding(`${page.title}\n${page.bodyMd}`)).vector,
    }))
  );

  const pairedIds = new Set<string>();
  for (let i = 0; i < embeddings.length; i += 1) {
    const a = embeddings[i];
    if (pairedIds.has(a.page.id)) continue;

    for (let j = i + 1; j < embeddings.length; j += 1) {
      const b = embeddings[j];
      if (pairedIds.has(b.page.id)) continue;
      if (a.page.source !== b.page.source) continue;

      const sim = cosineSimilarity(a.vec, b.vec);
      if (sim < 0.85) continue;

      // Keep the pinned or more recently updated page as primary.
      const [primary, secondary]: [BrainPage, BrainPage] =
        a.page.pinned && !b.page.pinned
          ? [a.page, b.page]
          : !a.page.pinned && b.page.pinned
            ? [b.page, a.page]
            : Date.parse(a.page.updatedAt) >= Date.parse(b.page.updatedAt)
              ? [a.page, b.page]
              : [b.page, a.page];

      const key = proposalDedupeKey(
        "merge_duplicate",
        [primary.id, secondary.id],
        primary.slug
      );
      if (existingKeys.has(key)) continue;

      const mergedBodyMd =
        primary.bodyMd.trim() === secondary.bodyMd.trim()
          ? primary.bodyMd
          : `${primary.bodyMd.trim()}\n\n---\n\nMerged from \`${secondary.slug}\`:\n\n${secondary.bodyMd.trim()}`;

      const proposal = await createBrainProposal(db, {
        orgId,
        kind: "merge_duplicate",
        title: `Merge duplicate "${secondary.title}" into "${primary.title}"`,
        rationale: `Detected high semantic similarity (${(sim * 100).toFixed(0)}%) between ${primary.slug} and ${secondary.slug}.`,
        targetPageIds: [primary.id, secondary.id],
        proposedPayload: {
          source: primary.source,
          primarySlug: primary.slug,
          archiveSlug: secondary.slug,
          title: primary.title,
          mergedBodyMd,
          similarity: Number(sim.toFixed(4)),
        },
        evalPassed: true,
      });

      existingKeys.add(key);
      pairedIds.add(primary.id);
      pairedIds.add(secondary.id);
      created.push(proposal);
      break;
    }
  }

  // 2. Detect stale unpinned pages beyond staleDays.
  for (const page of pages) {
    if (page.pinned) continue;
    if (page.pageType === "handoff" || page.pageType === "app_context") continue;
    const updatedMs = Date.parse(page.updatedAt);
    if (!Number.isFinite(updatedMs) || updatedMs >= staleCutoffMs) continue;

    const key = proposalDedupeKey("archive_stale", [page.id]);
    if (existingKeys.has(key)) continue;

    const ageDays = Math.floor((Date.now() - updatedMs) / (24 * 60 * 60 * 1000));
    const proposal = await createBrainProposal(db, {
      orgId,
      kind: "archive_stale",
      title: `Archive stale page "${page.title}"`,
      rationale: `Page ${page.source}/${page.slug} has not been updated in ${ageDays} days (threshold: ${staleDays} days) and is not pinned.`,
      targetPageIds: [page.id],
      proposedPayload: {
        source: page.source,
        slug: page.slug,
        ageDays,
      },
      evalPassed: true,
    });

    existingKeys.add(key);
    created.push(proposal);
  }

  // 3. Scan episodic views for mistake/failure episodes and propose safe lessons.
  const summarizerConfig = await resolveOrgSummarizerRuntimeConfig(db, orgId, {
    allowLoopback: isLocalAuthMode(),
  }).catch(() => null);
  let scannedEpisodes = 0;
  for (const principalId of principals) {
    const view = await getBrainEpisodeView(db, { orgId, principalId, limit: 24 });
    scannedEpisodes += view.length;

    const mistakeEpisodes = view.filter(isMistakeEpisode);
    if (mistakeEpisodes.length === 0) continue;

    const lead = mistakeEpisodes[0];
    let lessonTitle = `Lesson: ${lead.summaryLine.slice(0, 80)}`;
    const lessonSlug = `lessons/${slugifyMemoryTitle(lead.summaryLine.slice(0, 60) || "episode-lesson")}`;
    let lessonBody = mistakeEpisodes
      .slice(0, 3)
      .map((ep) => `- ${ep.rawContent?.trim() || ep.summaryLine}`)
      .join("\n");

    if (summarizerConfig) {
      const polished = await polishLessonDraftWithLlm(summarizerConfig, {
        title: lessonTitle,
        bullets: lessonBody,
      }).catch(() => null);
      if (polished) {
        lessonTitle = polished.title;
        lessonBody = polished.bodyMd;
      }
    }

    const safety = isSafeLessonProposal(lessonTitle, lessonBody);
    if (!safety.safe) continue;

    const key = proposalDedupeKey("lesson_from_mistake", [], lessonSlug);
    if (existingKeys.has(key)) continue;

    const proposal = await createBrainProposal(db, {
      orgId,
      kind: "lesson_from_mistake",
      title: lessonTitle,
      rationale: `Synthesized from ${mistakeEpisodes.length} recent mistake/failure episode(s) for principal ${principalId}.`,
      targetPageIds: [],
      proposedPayload: {
        source: "org",
        slug: lessonSlug,
        title: lessonTitle,
        bodyMd: lessonBody,
        pageType: "lesson",
        tags: ["lesson", "curator"],
      },
      evidenceEpisodeIds: mistakeEpisodes.slice(0, 5).map((ep) => ep.id),
      evalPassed: true,
      sourcePrincipalId: principalId,
    });

    existingKeys.add(key);
    created.push(proposal);
  }

  return {
    created,
    scannedPages: pages.length,
    scannedEpisodes,
  };
}
