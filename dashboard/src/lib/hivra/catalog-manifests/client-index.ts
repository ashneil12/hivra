// Lightweight client-safe projection of the Universal Catalog.
// Built from compact client-meta.json (~200 KB raw vs 1.66+ MB full manifests)
// with zero Zod or SHA-256 runtime cost. Parity against UNIVERSAL_CATALOG_MANIFESTS
// and certification-allowlist.json is enforced in catalog-manifests.test.ts.

import type { AgentDef } from "@/lib/hivra/agent-catalog";
import { isUniversalCatalogEnabled } from "@/lib/hivra/universal-catalog-flag";
import rawMeta from "./client-meta.json";
import type { UniversalCatalogAppId } from "./ids";
import type { CatalogAppCategory, CatalogSharedMemoryMode } from "./schema";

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
  recommendedCpu: number,
  recommendedRam: number,
  candidatesEncoded: string,
  cpuOptionsIdx: number,
  ramOptionsIdx: number,
  sharedMemory: "" | CatalogSharedMemoryMode,
  category: CatalogAppCategory,
];

interface CompactClientMetaPayload {
  readonly cpuOptions: readonly (readonly number[])[];
  readonly ramOptions: readonly (readonly number[])[];
  readonly tuples: readonly CompactCatalogTuple[];
}

const META = rawMeta as unknown as CompactClientMetaPayload;
const TUPLES = META.tuples;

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

export function isClientCatalogAppLaunchable(id: unknown, certifier = false): boolean {
  if (typeof id !== "string") return false;
  const t = TUPLE_BY_ID.get(id);
  if (!t) return false;
  return isUniversalCatalogEnabled() && (certifier || t[19] === 1);
}

export function getClientCatalogModelMeta(id: unknown): { name: string; managedVenice: boolean } | undefined {
  if (typeof id !== "string") return undefined;
  const t = TUPLE_BY_ID.get(id);
  if (!t) return undefined;
  return { name: t[1], managedVenice: t[14] === 1 };
}

export function getClientCatalogSizing(id: unknown): {
  floor: { cpu: number; ram: number };
  recommended: { cpu: number; ram: number };
} | undefined {
  if (typeof id !== "string") return undefined;
  const t = TUPLE_BY_ID.get(id);
  if (!t) return undefined;
  return {
    floor: { cpu: t[15], ram: t[16] },
    recommended: { cpu: t[20], ram: t[21] },
  };
}

export function getClientCatalogSharedMemoryInput(id: unknown): {
  id: string;
  name: string;
  tagline: string;
  category: CatalogAppCategory;
  badge: string;
  sharedMemory?: CatalogSharedMemoryMode;
} | undefined {
  if (typeof id !== "string") return undefined;
  const t = TUPLE_BY_ID.get(id);
  if (!t) return undefined;
  return {
    id: t[0],
    name: t[1],
    tagline: t[3],
    category: t[26],
    badge: t[6],
    ...(t[25] ? { sharedMemory: t[25] } : {}),
  };
}

export interface ClientProfileDetailEntry {
  resourceKind: "agent";
  name: string;
  runtimeId: UniversalCatalogAppId;
  placementRuntimeId: "catalog-app";
  managedCapacity: "plan";
  ownServer: true;
  lane: "hivra-agent";
  browser: "none";
  sizing: "pinned";
  recommended: {
    cpu: number;
    ram: number;
    maximumCpu: number;
    maximumRam: number;
    source: "recommended";
  };
  cpuOptions: readonly number[];
  ramOptions: readonly number[];
}

export function buildClientProfileDetails(): Record<UniversalCatalogAppId, ClientProfileDetailEntry> {
  return Object.fromEntries(
    TUPLES.map((t) => [
      t[0],
      {
        resourceKind: "agent" as const,
        name: t[1],
        runtimeId: t[0] as UniversalCatalogAppId,
        placementRuntimeId: "catalog-app" as const,
        managedCapacity: "plan" as const,
        ownServer: true as const,
        lane: "hivra-agent" as const,
        browser: "none" as const,
        sizing: "pinned" as const,
        recommended: {
          cpu: t[20],
          ram: t[21],
          maximumCpu: t[20],
          maximumRam: t[21],
          source: "recommended" as const,
        },
        cpuOptions: META.cpuOptions[t[23]],
        ramOptions: META.ramOptions[t[24]],
      } satisfies ClientProfileDetailEntry,
    ]),
  ) as unknown as Record<UniversalCatalogAppId, ClientProfileDetailEntry>;
}

export interface ClientResourcePolicy {
  floor: Readonly<{ cpu: number; ram: number }>;
  recommended: Readonly<{ cpu: number; ram: number; maximumCpu: number; maximumRam: number }>;
  candidates?: readonly Readonly<{ cpu: number; ram: number; maximumCpu: number; maximumRam: number }>[];
}

function parseCandidates(encoded: string): ClientResourcePolicy["candidates"] {
  if (!encoded) return undefined;
  return encoded.split(",").map((pair) => {
    const [cpuStr, ramStr] = pair.split(":");
    const cpu = Number(cpuStr);
    const ram = Number(ramStr);
    return { cpu, ram, maximumCpu: cpu, maximumRam: ram };
  });
}

export function buildClientResourcePolicies(): Record<UniversalCatalogAppId, ClientResourcePolicy> {
  return Object.fromEntries(
    TUPLES.map((t) => {
      const candidates = parseCandidates(t[22]);
      return [
        t[0],
        {
          floor: { cpu: t[15], ram: t[16] },
          recommended: { cpu: t[20], ram: t[21], maximumCpu: t[20], maximumRam: t[21] },
          ...(candidates ? { candidates } : {}),
        } satisfies ClientResourcePolicy,
      ];
    }),
  ) as unknown as Record<UniversalCatalogAppId, ClientResourcePolicy>;
}
