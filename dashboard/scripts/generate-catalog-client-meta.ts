import { writeFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  catalogAppHasWebSurface,
  catalogAppHostPort,
  UNIVERSAL_CATALOG_MANIFESTS,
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
];

const tuples: CompactCatalogTuple[] = UNIVERSAL_CATALOG_MANIFESTS.map((m) => {
  const webSurface = catalogAppHasWebSurface(m) ? 1 : 0;
  const hostPort = catalogAppHostPort(m) ?? 0;
  const cliChat = m.runtime.kind === "cli-web" && Boolean(m.runtime.cliChat) ? 1 : 0;
  const managedVenice = m.managedVenice ? 1 : 0;
  const llmWire = m.llm?.wire ?? "";
  const llmProviders = m.llm?.providers?.join(",") ?? "";
  const certified = hasCurrentCatalogCertification(m) ? 1 : 0;
  return [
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
  ];
});

const outPath = resolve(__dirname, "../src/lib/hivra/catalog-manifests/client-meta.json");
writeFileSync(outPath, JSON.stringify(tuples) + "\n", "utf8");
console.log(`Generated ${tuples.length} compact catalog entries (${Math.round(JSON.stringify(tuples).length / 1024)} KB) -> ${outPath}`);
