/**
 * Canonical public Hivra suite membership and quota facts shared across
 * `/hivra.txt`, `/llms.txt`, and public comparison/pricing surfaces.
 *
 * Pure ASCII-safe plain English (zero em/en dashes, zero software license
 * names, zero token words) so any consumer can interpolate directly without
 * violating public copy or pure-fiat compliance rules.
 */

export interface SuiteTierQuota {
  readonly id: "free" | "prime" | "pro" | "max";
  readonly label: string;
  readonly priceLabel: string;
  readonly computeSummary: string;
  readonly sandboxCreditSummary: string;
  readonly driveQuota: string;
  readonly memoryQuota: string;
  readonly meshCloudQuota: string;
  readonly note: string;
}

export const SUITE_TIER_QUOTAS = {
  free: {
    id: "free",
    label: "Free",
    priceLabel: "$0/mo",
    computeSummary: "Your own server or computer ($0 Hivra fee; no free managed cloud compute)",
    sandboxCreditSummary:
      "Optional prepaid pay-as-you-go cloud sandboxes from $10 (up to 4 concurrent sandboxes / 4 vCPU / 8 GB pool)",
    driveQuota: "Local / self-hosted Drive",
    memoryQuota: "1,000 hosted memories (uncapped locally via CLI)",
    meshCloudQuota: "Uncapped LAN P2P Mesh",
    note: "Self-host with Docker Compose, connect your own Proxmox or Ubuntu server, or run local CLI tools.",
  },
  prime: {
    id: "prime",
    label: "Prime",
    priceLabel: "$19.99/mo",
    computeSummary: "2 vCPU / 6 GB RAM / 40 GB SSD permanent compute",
    sandboxCreditSummary: "$20/mo included cloud sandbox credit (no rollover)",
    driveQuota: "250 GB Hivra Drive",
    memoryQuota: "25,000 memories",
    meshCloudQuota: "5 GB Mesh cloud",
    note: "Individual membership for always-on cloud computers and parallel cloud sandboxes.",
  },
  pro: {
    id: "pro",
    label: "Pro",
    priceLabel: "$39/mo",
    computeSummary: "4 vCPU / 12 GB RAM / 100 GB SSD permanent compute",
    sandboxCreditSummary: "$40/mo included cloud sandbox credit (no rollover)",
    driveQuota: "1 TB Hivra Drive",
    memoryQuota: "50,000 memories",
    meshCloudQuota: "20 GB Mesh cloud",
    note: "Individual membership with doubled permanent compute and sandbox capacity.",
  },
  max: {
    id: "max",
    label: "Max",
    priceLabel: "$99/mo",
    computeSummary: "10 vCPU / 30 GB RAM / 250 GB SSD permanent compute",
    sandboxCreditSummary: "$100/mo included cloud sandbox credit (no rollover)",
    driveQuota: "3 TB Hivra Drive (team drives)",
    memoryQuota: "150,000 memories",
    meshCloudQuota: "50 GB Mesh cloud",
    note: "High-capacity membership with team drives and fleet-scale permanent compute.",
  },
} as const satisfies Record<"free" | "prime" | "pro" | "max", SuiteTierQuota>;

export const SUITE_TIER_LIST: readonly SuiteTierQuota[] = [
  SUITE_TIER_QUOTAS.free,
  SUITE_TIER_QUOTAS.prime,
  SUITE_TIER_QUOTAS.pro,
  SUITE_TIER_QUOTAS.max,
];

export const PAYG_SANDBOX_SUMMARY =
  "Pay-as-you-go cloud sandboxes: $10 minimum top-up, starting at $0.025/hr (default 1 vCPU / 2 GB at $0.045/hr), auto-stopping at $0 balance.";
