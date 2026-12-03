// Universal catalog manifest registry.
//
// Entries live in one file per category group under catalog-manifests/manifests/
// plus verified JSON wave modules under manifests/waves/; this module
// concatenates them in display order and validates every manifest at module load
// so malformed entries fail fast in tests and builds before reaching Launch or
// the guest provisioner.
//
// Adding a new open-source agent or app to Hivra means adding one validated
// entry to the right category or wave file. No SQL migration and no provisioner
// release is needed once the catalog-app runner is deployed.

import type { CatalogAppManifest } from "../schema";
import { UNIVERSAL_CATALOG_IDS, type UniversalCatalogAppId } from "../ids";

export { UNIVERSAL_CATALOG_IDS, type UniversalCatalogAppId };
import { AI_INFRA_MANIFESTS } from "./ai-infra";
import { AI_WORKSPACE_MANIFESTS } from "./ai-workspaces";
import { CODING_AGENT_MANIFESTS } from "./coding-agents";
import { DASHBOARD_MANIFESTS } from "./dashboards";
import { DEV_TOOL_MANIFESTS } from "./dev-tools";
import { MEDIA_MANIFESTS } from "./media";
import { MONITORING_OPS_MANIFESTS } from "./monitoring-ops";
import { PERSONAL_AGENT_MANIFESTS } from "./personal-agents";
import { PRODUCTIVITY_MANIFESTS } from "./productivity";
import WAVE_01_MANIFESTS from "./waves/wave-01.json";
import WAVE_02_MANIFESTS from "./waves/wave-02.json";
import WAVE_03_MANIFESTS from "./waves/wave-03.json";
import WAVE_04_MANIFESTS from "./waves/wave-04.json";
import WAVE_05_MANIFESTS from "./waves/wave-05.json";
import WAVE_06_MANIFESTS from "./waves/wave-06.json";
import WAVE_07_MANIFESTS from "./waves/wave-07.json";
import WAVE_08_MANIFESTS from "./waves/wave-08.json";
import WAVE_09_MANIFESTS from "./waves/wave-09.json";
import WAVE_10_MANIFESTS from "./waves/wave-10.json";
import WAVE_11_MANIFESTS from "./waves/wave-11.json";
import WAVE_12_MANIFESTS from "./waves/wave-12.json";

const RAW_MANIFESTS: readonly CatalogAppManifest[] = [
  ...PERSONAL_AGENT_MANIFESTS,
  ...CODING_AGENT_MANIFESTS,
  ...AI_WORKSPACE_MANIFESTS,
  ...AI_INFRA_MANIFESTS,
  ...DEV_TOOL_MANIFESTS,
  ...PRODUCTIVITY_MANIFESTS,
  ...DASHBOARD_MANIFESTS,
  ...MONITORING_OPS_MANIFESTS,
  ...MEDIA_MANIFESTS,
  ...(WAVE_01_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_02_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_03_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_04_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_05_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_06_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_07_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_08_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_09_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_10_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_11_MANIFESTS as readonly CatalogAppManifest[]),
  ...(WAVE_12_MANIFESTS as readonly CatalogAppManifest[]),
];

// Manifest schemas and ID-list parity are enforced by catalog-manifests.test.ts.
// Avoid running 1,000+ synchronous Zod parses at module load in browser/serverless runtimes.
export const UNIVERSAL_CATALOG_MANIFESTS: readonly CatalogAppManifest[] = RAW_MANIFESTS;

