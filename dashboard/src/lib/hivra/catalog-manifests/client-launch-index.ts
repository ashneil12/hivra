// Launch-only compact projection of the Universal Catalog.
// Kept separate from client-meta.json so non-Launch dashboard routes
// (/dashboard/agents, /dashboard/agent/[id], /dashboard/computers, etc.)
// never download Launch descriptions, keywords, or starter prompts.

import rawLaunchMeta from "./client-launch-meta.json";
import { buildClientProfileDetails } from "./client-index";
import type { UniversalCatalogAppId } from "./ids";
import type { CatalogAppIconKey, CatalogAppJobId } from "./schema";

type CompactLaunchMetaTuple = readonly [
  id: string,
  iconIdx: number,
  description: string,
  jobsIdx: number,
  keywords: readonly string[],
  talk: string | null,
  sourceRepo: string,
  capabilityLine: string,
  firstTasks: readonly { readonly title: string; readonly prompt: string }[],
];

interface CompactLaunchMetaPayload {
  readonly icons: readonly CatalogAppIconKey[];
  readonly jobs: readonly (readonly CatalogAppJobId[])[];
  readonly tuples: readonly CompactLaunchMetaTuple[];
}

const LAUNCH_META = rawLaunchMeta as unknown as CompactLaunchMetaPayload;
const TUPLES = LAUNCH_META.tuples;

const TUPLE_BY_ID: ReadonlyMap<string, CompactLaunchMetaTuple> = new Map(
  TUPLES.map((t) => [t[0], t]),
);

const GITHUB_PREFIX = "https://github.com/";

function expandSourceUrl(sourceRepo: string): string {
  return sourceRepo.startsWith("http://") || sourceRepo.startsWith("https://")
    ? sourceRepo
    : `${GITHUB_PREFIX}${sourceRepo}`;
}

export function buildClientLaunchTiles<TIcon>(
  iconMap: Record<CatalogAppIconKey, TIcon>,
): Array<{ id: UniversalCatalogAppId; name: string; description: string; icon: TIcon }> {
  const details = buildClientProfileDetails();
  return TUPLES.map((t) => {
    const id = t[0] as UniversalCatalogAppId;
    return {
      id,
      name: details[id].name,
      description: t[2],
      icon: iconMap[LAUNCH_META.icons[t[1]]],
    };
  });
}

export interface ClientCatalogEntry {
  jobs: readonly CatalogAppJobId[];
  keywords: readonly string[];
  talk: string | null;
  sourceUrl: string | null;
  firstTasks: readonly { readonly title: string; readonly prompt: string }[];
  cover: null;
}

export function buildClientLaunchCatalogEntries(): Record<UniversalCatalogAppId, ClientCatalogEntry> {
  return Object.fromEntries(
    TUPLES.map((t) => [
      t[0],
      {
        jobs: LAUNCH_META.jobs[t[3]],
        keywords: t[4],
        talk: t[5],
        sourceUrl: expandSourceUrl(t[6]),
        firstTasks: t[8],
        cover: null,
      } satisfies ClientCatalogEntry,
    ]),
  ) as unknown as Record<UniversalCatalogAppId, ClientCatalogEntry>;
}

export function getClientCatalogCapabilityLine(id: unknown): string | undefined {
  if (typeof id !== "string") return undefined;
  return TUPLE_BY_ID.get(id)?.[7];
}
