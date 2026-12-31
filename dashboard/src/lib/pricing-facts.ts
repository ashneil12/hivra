import { ENTRY_PLAN_PRICE, LARGER_PLAN_PRICE } from "@/lib/blog/plan-facts";
import { PLANS } from "@/lib/subscription/plans";

export const SELF_HOST_SOURCE_URL = "https://github.com/hivra-cloud/hivra";

export interface HostedSize {
  planKey: "operator" | "fleet";
  price: string;
  monthlyCents: number;
  cpu: number;
  ramGb: number;
  storageGb: number;
  body: string;
  href: string;
}

function hostedSize(planKey: HostedSize["planKey"], price: string, body: string): HostedSize {
  const plan = PLANS[planKey];
  return {
    planKey,
    price,
    monthlyCents: plan.price,
    cpu: plan.totalCpu,
    ramGb: plan.totalRam / 1024,
    storageGb: plan.totalStorageGb,
    body,
    href: `/get-started?plan=${planKey}`,
  };
}

export const HOSTED_SIZES: HostedSize[] = [
  hostedSize("operator", ENTRY_PLAN_PRICE, "Hivra runs the computer for you."),
  hostedSize("fleet", LARGER_PLAN_PRICE, "The same, with twice the CPU and memory, for bigger builds and heavier workloads."),
];

export const HOSTED_AI = "No recurring AI credit included. Bring a supported account or key, or pay with Hivra credits.";

export function hostedSizes(entryMonthlyCents?: number): HostedSize[] {
  return HOSTED_SIZES.map((size) => size.planKey === "operator" && entryMonthlyCents !== undefined
    ? { ...size, monthlyCents: entryMonthlyCents, price: `$${(entryMonthlyCents / 100).toFixed(2)}` }
    : size);
}

export const PRICES_AS_OF = "2026-12-01";
