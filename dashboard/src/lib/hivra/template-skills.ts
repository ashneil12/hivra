import "server-only";

// Template skills (Wave 5.2 follow-up) — snapshot the curated skills an agent has
// installed, and coerce a stored snapshot back into a clean id list.
//
// A box's installed skills live as files; the box reports them via GET /api/skills
// (name + description, no body). We map those reported names back to CURATED_SKILLS
// ids with the same matcher the install picker uses (isCuratedSkillInstalled), and
// store just the ids on the template. Re-seeding a fork pulls each SKILL.md from
// the catalog, so no skill markdown ever lands in the DB. See the migration
// (20260613193000_agent_template_skills.sql) for the full design + rationale.
//
// WHY ONLY CURATED, NON-BANKR, CONTENT-BEARING SKILLS:
//   * curated     — a non-catalog (user-authored) skill has no catalog id and its
//                   body is user-typed/sensitive (can't survive a public share);
//                   carrying those is a later iteration.
//   * non-bankr   — the Bankr suite is auto-seeded onto every CLI box, so a
//                   template recording it would just be redundant noise.
//   * content     — only entries with an inline SKILL.md body are re-seedable;
//                   recording an id we can't reproduce would be misleading.

import { CURATED_SKILLS, type CuratedSkillEntry } from "@/data/curated-skills";
import { normalizeSavedName, type InstalledBoxSkill } from "@/lib/hivra/curated-skill-match";
import { readBoundedText } from "@/lib/mcp/bounded-body";
import { ssrfSafeFetch } from "@/lib/ssrf-safe-fetch";
import { checkOutboundUrlSafety } from "@/lib/url-safety";

interface BoxSkillsResponse {
  skills?: Array<{ name?: unknown }>;
}

interface TemplateSkillIndex {
  source: readonly CuratedSkillEntry[];
  eligibleIds: string[];
  tokenToEligibleIndexes: Map<string, number[]>;
}

let cachedTemplateIndex: TemplateSkillIndex | null = null;

function getTemplateSkillIndex(): TemplateSkillIndex {
  if (cachedTemplateIndex && cachedTemplateIndex.source === CURATED_SKILLS) {
    return cachedTemplateIndex;
  }
  const eligibleIds: string[] = [];
  const tokenToEligibleIndexes = new Map<string, number[]>();

  const registerToken = (token: string, eligibleIndex: number): void => {
    if (!token) return;
    const existing = tokenToEligibleIndexes.get(token);
    if (existing) {
      if (existing[existing.length - 1] !== eligibleIndex) existing.push(eligibleIndex);
    } else {
      tokenToEligibleIndexes.set(token, [eligibleIndex]);
    }
  };

  for (const entry of CURATED_SKILLS) {
    if (entry.category === "bankr") continue; // auto-seeded on every box
    if (typeof entry.content !== "string" || !entry.content.trim()) continue; // not re-seedable
    const eligibleIndex = eligibleIds.length;
    eligibleIds.push(entry.id);
    registerToken(normalizeSavedName(entry.name), eligibleIndex);
    registerToken(normalizeSavedName(entry.installedAs), eligibleIndex);
  }

  cachedTemplateIndex = { source: CURATED_SKILLS, eligibleIds, tokenToEligibleIndexes };
  return cachedTemplateIndex;
}

/**
 * Map a box's reported skills to the curated-catalog ids worth carrying in a
 * template: installed AND non-Bankr AND content-bearing (re-seedable). Pure.
 */
export function resolveTemplateSkillIds(boxSkills: InstalledBoxSkill[]): string[] {
  if (boxSkills.length === 0) return [];
  const index = getTemplateSkillIndex();
  const matchedIndexes = new Set<number>();
  for (const skill of boxSkills) {
    const token = normalizeSavedName(skill.name);
    if (!token) continue;
    const hits = index.tokenToEligibleIndexes.get(token);
    if (!hits) continue;
    for (const hit of hits) matchedIndexes.add(hit);
  }
  if (matchedIndexes.size === 0) return [];
  return Array.from(matchedIndexes)
    .sort((a, b) => a - b)
    .map((idx) => index.eligibleIds[idx]);
}

/**
 * Coerce a stored jsonb skills value into a clean, de-duped string[] of ids.
 * Tolerates null / non-array / non-string members so a malformed snapshot
 * degrades to [] rather than throwing.
 */
export function coerceSkillIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of value) {
    if (typeof x !== "string") continue;
    const id = x.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Best-effort: read a running box's installed skills over its token-gated
 * GET /api/skills and resolve them to curated ids. NEVER throws — any failure
 * (no url, box down, timeout, bad json) returns [] so a template still saves,
 * just without skills. Self-contained fetch (no dependency on the "use client"
 * box-API module) with a short timeout so it can't stall a template-create.
 */
const MAX_SKILLS_JSON_BYTES = 2 * 1024 * 1024;

export async function snapshotInstalledTemplateSkillIds(
  boxUrl: string | null | undefined,
  token: string | null | undefined,
): Promise<string[]> {
  let base = (boxUrl || "").trim();
  while (base.endsWith("/")) base = base.slice(0, -1);
  if (!base) return [];
  try {
    const target = `${base}/api/skills`;
    if (!checkOutboundUrlSafety(target).ok) return [];
    const headers: Record<string, string> = {};
    const t = (token || "").trim();
    if (t) headers.Authorization = `Bearer ${t}`;
    const r = await ssrfSafeFetch(target, {
      cache: "no-store",
      redirect: "error",
      headers,
      signal: AbortSignal.timeout(8_000),
    });
    if (!r.ok) {
      await r.body?.cancel().catch(() => {});
      return [];
    }
    const bounded = await readBoundedText(r, MAX_SKILLS_JSON_BYTES);
    if (!bounded.ok) return [];
    let j: BoxSkillsResponse;
    try {
      j = JSON.parse(bounded.text) as BoxSkillsResponse;
    } catch {
      return [];
    }
    const reported: InstalledBoxSkill[] = (Array.isArray(j.skills) ? j.skills : [])
      .map((s) => ({ name: typeof s?.name === "string" ? s.name : "" }))
      .filter((s) => s.name);
    return resolveTemplateSkillIds(reported);
  } catch {
    return [];
  }
}
