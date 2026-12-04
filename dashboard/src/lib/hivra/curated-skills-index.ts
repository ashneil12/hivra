import type { CuratedSkillEntry } from "@/data/curated-skills";

let curatedSkillsPromise: Promise<readonly CuratedSkillEntry[]> | null = null;
let curatedSkillsMapPromise: Promise<ReadonlyMap<string, CuratedSkillEntry>> | null = null;
let curatedSkillsByCategoryPromise: Promise<ReadonlyMap<string, readonly CuratedSkillEntry[]>> | null = null;

/**
 * Build an O(1) lookup map keyed by skill id. Pure and reusable by sync callers
 * without forcing a static import of the 459 KB curated catalog into this module.
 */
export function buildCuratedSkillsMap(
  skills: readonly CuratedSkillEntry[],
): Map<string, CuratedSkillEntry> {
  const map = new Map<string, CuratedSkillEntry>();
  for (const skill of skills) {
    map.set(skill.id, skill);
  }
  return map;
}

/**
 * Group curated skills by category into an O(1) lookup map.
 */
export function buildCuratedSkillsByCategory(
  skills: readonly CuratedSkillEntry[],
): Map<string, CuratedSkillEntry[]> {
  const byCategory = new Map<string, CuratedSkillEntry[]>();
  for (const skill of skills) {
    const key = skill.category ?? "";
    const bucket = byCategory.get(key);
    if (bucket) {
      bucket.push(skill);
    } else {
      byCategory.set(key, [skill]);
    }
  }
  return byCategory;
}

/**
 * Lazily load the curated skills catalog via dynamic import so server modules
 * that rarely need skill bodies (like instance-service) do not eagerly parse
 * the 459 KB data module at cold start.
 */
export function loadCuratedSkills(): Promise<readonly CuratedSkillEntry[]> {
  if (!curatedSkillsPromise) {
    curatedSkillsPromise = import("@/data/curated-skills")
      .then((mod) => mod.CURATED_SKILLS)
      .catch((err) => {
        curatedSkillsPromise = null;
        throw err;
      });
  }
  return curatedSkillsPromise;
}

/**
 * Lazily load and cache an O(1) id -> CuratedSkillEntry map.
 */
export function getCuratedSkillsMap(): Promise<ReadonlyMap<string, CuratedSkillEntry>> {
  if (!curatedSkillsMapPromise) {
    curatedSkillsMapPromise = loadCuratedSkills()
      .then((skills) => buildCuratedSkillsMap(skills))
      .catch((err) => {
        curatedSkillsMapPromise = null;
        throw err;
      });
  }
  return curatedSkillsMapPromise;
}

/**
 * O(1) lookup of a single curated skill by id (lazily loading the catalog on first use).
 */
export async function findCuratedSkillById(id: string): Promise<CuratedSkillEntry | undefined> {
  const map = await getCuratedSkillsMap();
  return map.get(id);
}

/**
 * O(1) category lookup (lazily loading and indexing the catalog on first use).
 */
export async function getCuratedSkillsByCategory(
  category: string,
): Promise<readonly CuratedSkillEntry[]> {
  if (!curatedSkillsByCategoryPromise) {
    curatedSkillsByCategoryPromise = loadCuratedSkills()
      .then((skills) => buildCuratedSkillsByCategory(skills))
      .catch((err) => {
        curatedSkillsByCategoryPromise = null;
        throw err;
      });
  }
  const byCategory = await curatedSkillsByCategoryPromise;
  return byCategory.get(category) ?? [];
}
