import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  catalogAppHasWebSurface,
  catalogAppHostPort,
  UNIVERSAL_CATALOG_MANIFESTS,
  type CatalogAppCategory,
  type CatalogAppIconKey,
  type CatalogAppJobId,
  type CatalogSharedMemoryMode,
} from "../src/lib/hivra/catalog-manifests/index";
import { hasCurrentCatalogCertification } from "../src/lib/hivra/catalog-manifests/certification";

export type CompactCatalogTuple = [
  id: string,
  name: string,
  vendor: string,
  tagline: string,
  minPlan: "free" | "pro" | "power",
  weight: number,
  badge: string,
  accent: string,
  license: string,
  runtimeKind: "docker-web" | "docker-stack" | "cli-web",
  webSurface: 0 | 1,
  hostPort: number,
  dashboardPath: string,
  cliChat: 0 | 1,
  managedVenice: 0 | 1,
  floorCpu: number,
  floorRam: number,
  llmWire: string,
  llmProviders: string,
  certified: 0 | 1,
  recommendedCpu: number,
  recommendedRam: number,
  candidatesEncoded: string,
  cpuOptionsIdx: number,
  ramOptionsIdx: number,
  sharedMemory: "" | CatalogSharedMemoryMode,
  category: CatalogAppCategory,
];

export interface CompactClientMetaPayload {
  cpuOptions: number[][];
  ramOptions: number[][];
  tuples: CompactCatalogTuple[];
}

export type CompactLaunchMetaTuple = [
  id: string,
  iconIdx: number,
  description: string,
  jobsIdx: number,
  keywords: string[],
  talk: string | null,
  sourceRepo: string,
  capabilityLine: string,
  firstTasks: Array<{ title: string; prompt: string }>,
];

export interface CompactLaunchMetaPayload {
  icons: CatalogAppIconKey[];
  jobs: CatalogAppJobId[][];
  tuples: CompactLaunchMetaTuple[];
}

function internPalette<T>(palette: T[], byKey: Map<string, number>, value: T): number {
  const key = JSON.stringify(value);
  const existing = byKey.get(key);
  if (existing !== undefined) return existing;
  const idx = palette.length;
  palette.push(value);
  byKey.set(key, idx);
  return idx;
}

const cpuOptionsPalette: number[][] = [];
const cpuOptionsByKey = new Map<string, number>();
const ramOptionsPalette: number[][] = [];
const ramOptionsByKey = new Map<string, number>();

const iconsPalette: CatalogAppIconKey[] = [];
const iconsByKey = new Map<string, number>();
const jobsPalette: CatalogAppJobId[][] = [];
const jobsByKey = new Map<string, number>();

const tuples: CompactCatalogTuple[] = [];
const launchTuples: CompactLaunchMetaTuple[] = [];

const GITHUB_PREFIX = "https://github.com/";

for (const m of UNIVERSAL_CATALOG_MANIFESTS) {
  const webSurface: 0 | 1 = catalogAppHasWebSurface(m) ? 1 : 0;
  const hostPort = catalogAppHostPort(m) ?? 0;
  const cliChat: 0 | 1 = m.runtime.kind === "cli-web" && Boolean(m.runtime.cliChat) ? 1 : 0;
  const managedVenice: 0 | 1 = m.managedVenice ? 1 : 0;
  const llmWire = m.llm?.wire ?? "";
  const llmProviders = m.llm?.providers?.join(",") ?? "";
  const certified: 0 | 1 = hasCurrentCatalogCertification(m) ? 1 : 0;
  const candidatesEncoded = m.candidates
    ? m.candidates.map((c) => `${c.cpu}:${c.ram}`).join(",")
    : "";
  const cpuOptionsIdx = internPalette(cpuOptionsPalette, cpuOptionsByKey, [...m.cpuOptions]);
  const ramOptionsIdx = internPalette(ramOptionsPalette, ramOptionsByKey, [...m.ramOptions]);
  const sharedMemory: "" | CatalogSharedMemoryMode = m.sharedMemory ?? "";

  tuples.push([
    m.id,
    m.name,
    m.vendor,
    m.tagline,
    m.minPlan,
    m.weight,
    m.badge ?? "",
    m.accent,
    m.license,
    m.runtime.kind,
    webSurface,
    hostPort,
    webSurface && m.dashboardPath ? m.dashboardPath : "",
    cliChat,
    managedVenice,
    m.floor.cpu,
    m.floor.ram,
    llmWire,
    llmProviders,
    certified,
    m.recommended.cpu,
    m.recommended.ram,
    candidatesEncoded,
    cpuOptionsIdx,
    ramOptionsIdx,
    sharedMemory,
    m.category,
  ]);

  const iconIdx = internPalette(iconsPalette, iconsByKey, m.icon);
  const jobsIdx = internPalette(jobsPalette, jobsByKey, [...m.jobs]);
  const sourceRepo = m.sourceUrl.startsWith(GITHUB_PREFIX)
    ? m.sourceUrl.slice(GITHUB_PREFIX.length)
    : m.sourceUrl;

  launchTuples.push([
    m.id,
    iconIdx,
    m.description,
    jobsIdx,
    [...m.keywords],
    m.talk,
    sourceRepo,
    m.capabilityLine,
    m.firstTasks.map((t) => ({ title: t.title, prompt: t.prompt })),
  ]);
}

const metaPayload: CompactClientMetaPayload = {
  cpuOptions: cpuOptionsPalette,
  ramOptions: ramOptionsPalette,
  tuples,
};
const launchPayload: CompactLaunchMetaPayload = {
  icons: iconsPalette,
  jobs: jobsPalette,
  tuples: launchTuples,
};

const metaPath = resolve(__dirname, "../src/lib/hivra/catalog-manifests/client-meta.json");
const launchPath = resolve(__dirname, "../src/lib/hivra/catalog-manifests/client-launch-meta.json");
const metaJson = JSON.stringify(metaPayload);
const launchJson = JSON.stringify(launchPayload);
writeFileSync(metaPath, metaJson + "\n", "utf8");
writeFileSync(launchPath, launchJson + "\n", "utf8");
console.log(`Generated ${tuples.length} compact client-meta entries (${Math.round(metaJson.length / 1024)} KB) -> ${metaPath}`);
console.log(`Generated ${launchTuples.length} compact client-launch-meta entries (${Math.round(launchJson.length / 1024)} KB) -> ${launchPath}`);
