export type CatalogTier = "verified" | "community";

export const COMMUNITY_CATALOG_DISCLOSURE =
  "Community Catalog: locally verified open-source license, container boot and gateway proxy without per-app live Canary certification; click to try unmodified on your computer.";

export function formatCatalogHostingDisclaimer(params: {
  name: string;
  vendor: string;
  license: string;
  isContainer: boolean;
  isStack: boolean;
  hasWebSurface: boolean;
  managedVenice: boolean;
  tier: CatalogTier;
  deploymentMode: "hivra-managed" | "self-managed";
}): string {
  const credentialNotice = params.deploymentMode === "self-managed"
    ? "Credentials may be stored on the agent computer. Whoever controls the connected host can access its infrastructure; Hivra does not become the host operator."
    : "Credentials may be stored on the agent computer. Hivra administrators retain infrastructure access on Hivra-managed hosts.";
  const upstreamMethod = params.isContainer
    ? `pulls the official ${params.name} container image${params.isStack ? "s" : ""} (${params.license}) unmodified`
    : `installs the official ${params.name} release (${params.license}) unmodified`;
  const surfaceText = params.hasWebSurface
    ? `and serves ${params.name}'s own interface through Hivra's authenticated gateway`
    : "and connects Hivra's chat, terminal and files tabs to it";
  const modelText = params.managedVenice
    ? " Models can run through Venice on Hivra credits or your own API key."
    : "";
  const tierNotice = params.tier === "community" ? ` ${COMMUNITY_CATALOG_DISCLOSURE}` : "";
  return `This ${upstreamMethod} on the agent's private virtual machine ${surfaceText}.${modelText} Update it with the Update button.${tierNotice} ${credentialNotice} Hivra is an independent hosting service and isn't affiliated with or endorsed by ${params.vendor}.`;
}
