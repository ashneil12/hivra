import "server-only";

import { z } from "zod";
import type { PortableProvisionerBundleAsset } from "./connection-preparation";
import type { FirstBootOperationScope } from "./first-boot-operations";
import {
  providerGuestBundleManifest,
  providerGuestBundleReceipt,
  type ProviderGuestClock,
} from "./provider-guest-bundle";
import {
  parseProviderDesktopLaunch,
  type ProviderDesktopLaunch,
  type ProviderDesktopLaunchAuthority,
} from "./provider-desktop-launch-contract";
import {
  buildProviderWorkerPlanCore,
  buildWorkerBundleSchema,
  buildWorkerCleanupProfileSchema,
  isValidWorkerReceiptState,
  WorkerCleanupSchema,
  WorkerStateSchema,
  WorkerUuidSchema,
  computeWorkerClosureSha256,
  CURRENT_BUNDLE_SHA256,
  CURRENT_PROVISIONER_RELEASE,
  CURRENT_PROVISIONER_VERSION,
  HISTORICAL_DESKTOP_WORKER_BUNDLES,
  parseProviderWorkerReceiptCore,
  type ProviderDesktopProvisionerVersion,
} from "./provider-worker-core";

/** Staged, PRIVATE v3 desktop contract. Public launch and the default operation store
 * remain v1-only. The desktop SQL fence is separate: an adapter must acquire its
 * cleanup grant BEFORE fresh SSH and record proof against that captured grant.
 * Existing v1 recovery and historical release records deliberately stay intact.
 */
const PROFILE = "desktop-owned-services-v1" as const;
const closureSha256 = computeWorkerClosureSha256(["remote-desktop/provider-service-owner.py"]);

const EXTENDED_MAX_RUN_VERSIONS = new Set<string>([
  CURRENT_PROVISIONER_VERSION,
  "2026.12.29.2", "2026.12.29.1", "2026.12.17.2", "2026.12.17.1", "2026.12.16.2", "2026.12.16.1", "2026.12.13.1", "2026.12.12.1", "2026.12.07.1", "2026.12.03.2", "2026.12.03.1", "2026.12.02.4", "2026.12.02.3", "2026.12.02.2", "2026.12.02.1", "2026.12.01.2", "2026.12.01.1", "2026.11.30.1", "2026.11.29.3", "2026.11.29.2", "2026.11.29.1", "2026.11.28.3", "2026.11.28.2", "2026.11.28.1", "2026.11.27.7", "2026.11.27.6", "2026.11.27.5", "2026.11.27.4", "2026.11.27.3", "2026.11.27.2", "2026.11.27.1", "2026.11.26.1", "2026.11.25.2", "2026.11.25.1", "2026.11.23.1", "2026.11.22.3", "2026.11.22.2", "2026.11.22.1", "2026.11.11.4", "2026.11.11.3", "2026.11.11.2", "2026.11.11.1", "2026.11.10.5", "2026.11.10.4", "2026.11.10.3", "2026.11.10.2", "2026.11.10.1", "2026.11.03.1", "2026.10.20.2", "2026.10.20.1", "2026.10.07.1", "2026.09.24.4", "2026.09.24.3", "2026.09.24.2", "2026.09.24.1", "2026.09.22.2", "2026.09.22.1", "2026.09.21.1", "2026.09.15.2", "2026.09.06.3", "2026.09.06.2", "2026.09.06.1", "2026.09.05.10", "2026.09.05.9", "2026.09.05.8",
]);

const BOUND_RELEASE_VERSIONS = new Set<string>([
  CURRENT_PROVISIONER_VERSION,
  "2026.09.05.6", "2026.12.29.2", "2026.12.29.1", "2026.12.17.2", "2026.12.17.1", "2026.12.16.2", "2026.12.16.1", "2026.12.13.1", "2026.12.12.1", "2026.12.07.1", "2026.12.03.2", "2026.12.03.1", "2026.12.02.4", "2026.12.02.3", "2026.12.02.2", "2026.12.02.1", "2026.12.01.2", "2026.12.01.1", "2026.11.30.1", "2026.11.29.3", "2026.11.29.2", "2026.11.29.1", "2026.11.28.3", "2026.11.28.2", "2026.11.28.1", "2026.11.27.7", "2026.11.27.6", "2026.11.27.5", "2026.11.27.4", "2026.11.27.3", "2026.11.27.2", "2026.11.27.1", "2026.11.26.1", "2026.11.25.2", "2026.11.25.1", "2026.11.23.1", "2026.11.22.3", "2026.11.22.2", "2026.11.22.1", "2026.11.21.1", "2026.11.20.5", "2026.11.20.4", "2026.11.20.3", "2026.11.20.2", "2026.11.20.1", "2026.11.19.1", "2026.11.18.5", "2026.11.18.4", "2026.11.18.3", "2026.11.18.2", "2026.11.18.1", "2026.11.17.9", "2026.11.17.8", "2026.11.17.7", "2026.11.17.6", "2026.11.17.5", "2026.11.17.4", "2026.11.17.3", "2026.11.17.2", "2026.11.17.1", "2026.11.15.8", "2026.11.15.7", "2026.11.15.6", "2026.11.15.5", "2026.11.15.3", "2026.11.15.2", "2026.11.15.1", "2026.11.14.1", "2026.11.13.6", "2026.11.13.5", "2026.11.13.4", "2026.11.13.3", "2026.11.13.2", "2026.11.13.1", "2026.11.12.5", "2026.11.12.4", "2026.11.12.3", "2026.11.12.2", "2026.11.12.1", "2026.11.11.7", "2026.11.11.6", "2026.11.11.5", "2026.11.11.4", "2026.11.11.3", "2026.11.11.2", "2026.11.11.1", "2026.11.10.5", "2026.11.10.4", "2026.11.10.3", "2026.11.10.2", "2026.11.10.1", "2026.11.03.1", "2026.10.20.2", "2026.10.20.1", "2026.10.07.1", "2026.09.24.4", "2026.09.24.3", "2026.09.24.2", "2026.09.24.1", "2026.09.22.2", "2026.09.22.1", "2026.09.21.1", "2026.09.15.2", "2026.09.15.1", "2026.09.08.3", "2026.09.07.1", "2026.09.06.4", "2026.09.06.3", "2026.09.06.2", "2026.09.06.1", "2026.09.05.10", "2026.09.05.9", "2026.09.05.8", "2026.09.05.7",
]);

function desktopIdentity(version: ProviderDesktopProvisionerVersion, bundle: string) {
  return z.object({
    version: z.literal(3),
    agentId: WorkerUuidSchema,
    operationId: WorkerUuidSchema,
    bundle: buildWorkerBundleSchema(version, bundle),
    desktopCleanup: buildWorkerCleanupProfileSchema(PROFILE, closureSha256),
  }).strict();
}

const CurrentIdentity = desktopIdentity(CURRENT_PROVISIONER_VERSION, CURRENT_BUNDLE_SHA256);
const Identity = z.union([
  CurrentIdentity,
  ...HISTORICAL_DESKTOP_WORKER_BUNDLES.map(([version, bundle]) => desktopIdentity(version, bundle)),
] as [typeof CurrentIdentity, typeof CurrentIdentity, ...Array<ReturnType<typeof desktopIdentity>>]);

export type ProviderDesktopWorkerIdentity = z.infer<typeof Identity>;
export function parseProviderDesktopWorkerIdentity(input: unknown): ProviderDesktopWorkerIdentity {
  try { return Identity.parse(input); }
  catch { throw new Error("Invalid provider desktop worker identity"); }
}

const Receipt = z.object({
  version: z.literal(3),
  identity: Identity,
  state: WorkerStateSchema,
  stopped: z.boolean(),
  desktopCleanup: WorkerCleanupSchema,
}).strict().refine(value => isValidWorkerReceiptState(value.state, value.stopped, value.desktopCleanup));
export type ProviderDesktopWorkerReceipt = z.infer<typeof Receipt>;
export type ProviderDesktopWorkerInput = { scope: FirstBootOperationScope; agentId: string; operationId: string } & (
  { action: "start"; assets: PortableProvisionerBundleAsset[]; launch: ProviderDesktopLaunch; authority: ProviderDesktopLaunchAuthority }
  | { action: "status" | "cancel"; identity: ProviderDesktopWorkerIdentity }
);

/** No host/key lookup, grant acquisition or execution. Authority must come from
 * the original server-owned access journal, never the browser. Recovery only
 * uses the original identity and does not reload launch credentials.
 */
export function buildProviderDesktopWorkerPlan(input: ProviderDesktopWorkerInput, clock: ProviderGuestClock) {
  try {
    if (!["start", "status", "cancel"].includes(input.action)) throw new Error();
    let launch: ProviderDesktopLaunch | undefined;
    if (input.action === "start") {
      if (input.authority.computerId !== input.agentId) throw new Error();
      launch = parseProviderDesktopLaunch(input.launch, input.authority);
    }
    const identity = (input.action === "start" ? CurrentIdentity : Identity).parse(input.action === "start"
      ? {
        version: 3,
        agentId: input.agentId,
        operationId: input.operationId,
        bundle: providerGuestBundleReceipt(input.scope, input.assets),
        desktopCleanup: { profile: PROFILE, closureSha256 },
      }
      : input.identity);
    const maxRunMs = EXTENDED_MAX_RUN_VERSIONS.has(identity.bundle.provisionerVersion) ? 1_200_000 : 480_000;
    return buildProviderWorkerPlanCore({
      action: input.action,
      agentId: input.agentId,
      operationId: input.operationId,
      scope: input.scope,
      clock,
      maxRunMs,
      identity,
      manifest: input.action === "start" ? providerGuestBundleManifest(input.scope, input.assets) : undefined,
      launch,
      unverifiedErrorMessage: "Provider desktop installer operation could not be verified",
      verifyRecipe: (provisionerVersion, recipe) => {
        if (!BOUND_RELEASE_VERSIONS.has(provisionerVersion)) throw new Error();
        if (provisionerVersion === CURRENT_PROVISIONER_VERSION) {
          const worker = CURRENT_PROVISIONER_RELEASE.files.find(file => file.path === "hivra-provider-worker.py");
          if (!worker || recipe.workerSha256 !== worker.sha256 || recipe.workerSize !== worker.bytes) throw new Error();
        }
      },
    });
  } catch { throw new Error("Invalid provider desktop worker request"); }
}

/** Cleanup authority is distinct from installer outcome and must match the
 * guest boot sampled on this invocation. Persisting this receipt alone is not
 * a timeless readiness/delete grant or proof of whole-computer teardown.
 */
export function parseProviderDesktopWorkerReceipt(output: string, expected: ProviderDesktopWorkerIdentity, clock: ProviderGuestClock): ProviderDesktopWorkerReceipt {
  return parseProviderWorkerReceiptCore({
    output,
    expected,
    clock,
    identitySchema: Identity,
    receiptSchema: Receipt,
    cleanupKey: "desktopCleanup",
    errorMessage: "Invalid provider desktop worker receipt",
  });
}
