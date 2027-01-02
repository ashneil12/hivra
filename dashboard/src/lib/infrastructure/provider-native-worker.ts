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
  buildProviderWorkerPlanCore,
  buildWorkerBundleSchema,
  buildWorkerCleanupProfileSchema,
  isValidWorkerReceiptState,
  WorkerCleanupSchema,
  WorkerStateSchema,
  computeWorkerClosureSha256,
  CURRENT_BUNDLE_SHA256,
  CURRENT_PROVISIONER_VERSION,
  HISTORICAL_DESKTOP_WORKER_BUNDLES,
  HISTORICAL_PRE_DESKTOP_NATIVE_BUNDLES,
  parseProviderWorkerReceiptCore,
  WorkerUuidSchema,
  type ProviderNativeProvisionerVersion,
} from "./provider-worker-core";

/** Staged, PRIVATE v2 contract. Public launch and the default operation store
 * remain v1-only. The native SQL fence is separate: an adapter must acquire its
 * cleanup grant BEFORE fresh SSH and record proof against that captured grant.
 * Existing v1 recovery and historical release records deliberately stay intact.
 */
const PROFILE = "deepseek-owned-service-v1" as const;
const PRIOR_CLOSURE_SHA256 = "ec0ab1faeadd46c4a21f03bde01b24e88f5d2a7e89f632b9c0e193cb51713b91";
const CLOSURE_OVERRIDES = new Map<string, string>([
  ["2026.12.01.2", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.02.1", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.02.2", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.02.3", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.02.4", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.03.1", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.03.2", "225b34037e063c52dcf7d25f76991fc2026aacb30165aaaf2ec58261766f98fe"],
  ["2026.12.07.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.12.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.13.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.16.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.16.2", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.17.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.17.2", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.29.1", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
  ["2026.12.29.2", "de2fec9e81722946940dccdab193b12a44bd3c48cfa83c480481e035f90e8e91"],
]);
const closureSha256 = computeWorkerClosureSha256([
  "deepseek-harness/bux-hivra-chat.service",
  "deepseek-harness/install-native.py",
  "deepseek-harness/service-owner.py",
]);

function nativeIdentity(version: ProviderNativeProvisionerVersion, bundle: string, closure: string = PRIOR_CLOSURE_SHA256) {
  return z.object({
    version: z.literal(2),
    agentId: WorkerUuidSchema,
    operationId: WorkerUuidSchema,
    bundle: buildWorkerBundleSchema(version, bundle),
    nativeCleanup: buildWorkerCleanupProfileSchema(PROFILE, closure),
  }).strict();
}

const CurrentIdentity = nativeIdentity(CURRENT_PROVISIONER_VERSION, CURRENT_BUNDLE_SHA256, closureSha256);
const Identity = z.union([
  CurrentIdentity,
  ...HISTORICAL_DESKTOP_WORKER_BUNDLES.map(([version, bundle]) =>
    nativeIdentity(version, bundle, CLOSURE_OVERRIDES.get(version) ?? PRIOR_CLOSURE_SHA256),
  ),
  ...HISTORICAL_PRE_DESKTOP_NATIVE_BUNDLES.map(([version, bundle]) =>
    nativeIdentity(version, bundle, CLOSURE_OVERRIDES.get(version) ?? PRIOR_CLOSURE_SHA256),
  ),
] as [typeof CurrentIdentity, typeof CurrentIdentity, ...Array<ReturnType<typeof nativeIdentity>>]);

export type ProviderNativeWorkerIdentity = z.infer<typeof Identity>;
export function parseProviderNativeWorkerIdentity(input: unknown): ProviderNativeWorkerIdentity {
  try { return Identity.parse(input); }
  catch { throw new Error("Invalid provider native worker identity"); }
}

function canonicalHostname(value: string) {
  return value.length <= 253 && value.includes(".") && /^[a-z]{2,63}$/.test(value.split(".").at(-1)!)
    && value.split(".").every(label => !label.startsWith("xn--") && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}
const Hostname = z.string().refine(canonicalHostname);
const DirectHostname = z.string().regex(/^(?:[0-9]{1,3}-){3}[0-9]{1,3}\.sslip\.io$/).refine(value =>
  value.slice(0, -".sslip.io".length).split("-").every(octet => Number(octet) <= 255 && String(Number(octet)) === octet));
const Access = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("cloudflare-named"), hostname: Hostname, tunnelId: WorkerUuidSchema }).strict(),
  z.object({ mode: z.literal("direct-https"), hostname: DirectHostname, tunnelId: z.null() }).strict(),
]);
export type ProviderNativeAccess = z.infer<typeof Access>;
export function parseProviderNativeAccess(input: unknown): ProviderNativeAccess {
  try { return Access.parse(input); }
  catch { throw new Error("Invalid provider native access binding"); }
}

const Launch = z.object({
  version: z.literal(2),
  agentKind: z.literal("deepseek-harness"),
  computerSubstrate: z.literal("provider-vm"),
  wantBrowser: z.boolean().nullable(),
  modelKey: z.literal(""),
  modelBaseUrl: z.literal(""),
  model: z.literal(""),
  publicOrigin: z.string().refine(value => value.startsWith("https://") && canonicalHostname(value.slice(8))),
  tunnelToken: z.string().regex(/^[A-Za-z0-9._=-]{1,8192}$/).nullable(),
  accessHostname: DirectHostname.nullable(),
}).strict().refine(value => (value.tunnelToken === null) !== (value.accessHostname === null)
  && (value.accessHostname === null || value.publicOrigin === `https://${value.accessHostname}`));
export type ProviderNativeLaunch = z.infer<typeof Launch>;

const Receipt = z.object({
  version: z.literal(2),
  identity: Identity,
  state: WorkerStateSchema,
  stopped: z.boolean(),
  nativeCleanup: WorkerCleanupSchema,
}).strict().refine(value => isValidWorkerReceiptState(value.state, value.stopped, value.nativeCleanup));
export type ProviderNativeWorkerReceipt = z.infer<typeof Receipt>;
export type ProviderNativeWorkerInput = { scope: FirstBootOperationScope; agentId: string; operationId: string } & (
  { action: "start"; assets: PortableProvisionerBundleAsset[]; launch: ProviderNativeLaunch; journaledHostname: string }
  | { action: "status" | "cancel"; identity: ProviderNativeWorkerIdentity }
);

/** No host/key lookup, grant acquisition or execution. The caller must pass its
 * durable access hostname, not one from the browser. Named and direct access
 * both bind the same canonical public origin BEFORE any dispatch grant.
 */
export function buildProviderNativeWorkerPlan(input: ProviderNativeWorkerInput, clock: ProviderGuestClock) {
  try {
    if (!["start", "status", "cancel"].includes(input.action)) throw new Error();
    let launch: ProviderNativeLaunch | undefined;
    if (input.action === "start") {
      launch = Launch.parse(input.launch);
      if (launch.publicOrigin !== `https://${Hostname.parse(input.journaledHostname)}`) throw new Error();
    }
    const identity = (input.action === "start" ? CurrentIdentity : Identity).parse(input.action === "start"
      ? {
        version: 2,
        agentId: input.agentId,
        operationId: input.operationId,
        bundle: providerGuestBundleReceipt(input.scope, input.assets),
        nativeCleanup: { profile: PROFILE, closureSha256 },
      }
      : input.identity);
    return buildProviderWorkerPlanCore({
      action: input.action,
      agentId: input.agentId,
      operationId: input.operationId,
      scope: input.scope,
      clock,
      maxRunMs: 480_000,
      identity,
      manifest: input.action === "start" ? providerGuestBundleManifest(input.scope, input.assets) : undefined,
      launch,
      unverifiedErrorMessage: "Provider native installer operation could not be verified",
    });
  } catch { throw new Error("Invalid provider native worker request"); }
}

/** Cleanup authority is distinct from installer outcome and must match the
 * guest boot sampled on this invocation. Persisting this receipt alone is not
 * a timeless readiness/delete grant or proof of whole-computer teardown.
 */
export function parseProviderNativeWorkerReceipt(output: string, expected: ProviderNativeWorkerIdentity, clock: ProviderGuestClock): ProviderNativeWorkerReceipt {
  return parseProviderWorkerReceiptCore({
    output,
    expected,
    clock,
    identitySchema: Identity,
    receiptSchema: Receipt,
    cleanupKey: "nativeCleanup",
    errorMessage: "Invalid provider native worker receipt",
  });
}
