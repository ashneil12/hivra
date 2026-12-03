// Lightweight client-safe projection of the Universal Catalog.
// Built from compact client-meta.json (~190 KB raw vs 2.35+ MB full manifests)
// with zero Zod or SHA-256 runtime cost. Parity against UNIVERSAL_CATALOG_MANIFESTS
// and certification-allowlist.json is enforced in catalog-manifests.test.ts.

import type { AgentDef } from "@/lib/hivra/agent-catalog";
import { isUniversalCatalogEnabled } from "@/lib/hivra/universal-catalog-flag";
import rawMeta from "./client-meta.json";
import type { UniversalCatalogAppId } from "./ids";

export type CompactCatalogTuple = readonly [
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

const TUPLES = rawMeta as unknown as readonly CompactCatalogTuple[];

const TUPLE_BY_ID: ReadonlyMap<string, CompactCatalogTuple> = new Map(
  TUPLES.map((t) => [t[0], t]),
);

function tupleToAgentDef(t: CompactCatalogTuple, catalogEnabled: boolean): AgentDef {
  const [
    id, name, vendor, tagline, minPlan, weight, badge, accent,
    , , webSurface, hostPort, dashboardPath, cliChat, managedVenice,
    floorCpu, floorRam, llmWire, llmProviders, certified,
  ] = t;
  return {
    id: id as UniversalCatalogAppId,
    name,
    vendor,
    tagline,
    minPlan,
    weight,
    browser: false,
    ...(badge ? { badge } : {}),
    accent,
    available: catalogEnabled && certified === 1,
    ...(cliChat === 1 ? { cliKind: "generic" as const } : {}),
    surface: webSurface === 1 ? "dashboard" : "chat",
    floor: { cpu: floorCpu, ram: floorRam },
    ...(hostPort > 0 ? { dashboardPort: hostPort } : {}),
    ...(webSurface === 1 && dashboardPath ? { dashboardPath } : {}),
    ...(managedVenice === 1 ? { managedVenice: true } : {}),
    ...(llmWire && llmProviders
      ? { llm: { wire: llmWire as NonNullable<AgentDef["llm"]>["wire"], providers: llmProviders.split(",") as NonNullable<AgentDef["llm"]>["providers"] } }
      : {}),
  };
}

export function buildClientCatalogAgentDefs(): AgentDef[] {
  const enabled = isUniversalCatalogEnabled();
  return TUPLES.map((t) => tupleToAgentDef(t, enabled));
}

export function clientCatalogHostingDisclaimer(
  id: string,
  deploymentMode: "hivra-managed" | "self-managed" = "hivra-managed",
): string | null {
  const t = TUPLE_BY_ID.get(id);
  if (!t) return null;
  const [, name, vendor, , , , , , license, runtimeKind, webSurface, , , , managedVenice] = t;
  const credentialNotice = deploymentMode === "self-managed"
    ? "Credentials may be stored on the agent computer. Whoever controls the connected host can access its infrastructure; Hivra does not become the host operator."
    : "Credentials may be stored on the agent computer. Hivra administrators retain infrastructure access on Hivra-managed hosts.";
  const upstreamMethod = runtimeKind === "docker-web" || runtimeKind === "docker-stack"
    ? `pulls the official ${name} container image${runtimeKind === "docker-stack" ? "s" : ""} (${license}) unmodified`
    : `installs the official ${name} release (${license}) unmodified`;
  const surfaceText = webSurface === 1
    ? `and serves ${name}'s own interface through Hivra's authenticated gateway`
    : `and connects Hivra's chat, terminal and files tabs to it`;
  const modelText = managedVenice === 1
    ? " Models can run through Venice on Hivra credits or your own API key."
    : "";
  return `This ${upstreamMethod} on the agent's private virtual machine ${surfaceText}.${modelText} Update it with the Update button. ${credentialNotice} Hivra is an independent hosting service and isn't affiliated with or endorsed by ${vendor}.`;
}
