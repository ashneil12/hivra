import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import currentRelease from "../../../provisioner-releases/2027.01.02.1.json";
import zswapAdmissionRelease from "../../../provisioner-releases/2026.12.29.2.json";
import encryptedLockdownRelease from "../../../provisioner-releases/2026.12.29.1.json";
import wave1HardeningRelease from "../../../provisioner-releases/2026.12.17.2.json";
import crossRuntimeGatewayRelease from "../../../provisioner-releases/2026.12.17.1.json";
import agentZeroResilienceRelease from "../../../provisioner-releases/2026.12.16.2.json";
import agentZeroDesktopRelease from "../../../provisioner-releases/2026.12.16.1.json";
import desktopCookieRelease from "../../../provisioner-releases/2026.12.13.1.json";
import hermesProxyKeepaliveRelease from "../../../provisioner-releases/2026.12.12.1.json";
import crossSpawnFixRelease from "../../../provisioner-releases/2026.12.07.1.json";
import containerSandboxRelease from "../../../provisioner-releases/2026.12.03.2.json";
import auditHardeningRelease from "../../../provisioner-releases/2026.12.03.1.json";
import authHardeningRelease from "../../../provisioner-releases/2026.12.02.4.json";
import catalogPortRangeRelease from "../../../provisioner-releases/2026.12.02.3.json";
import callbackHeaderRelease from "../../../provisioner-releases/2026.12.02.2.json";
import provisionerTurboRelease from "../../../provisioner-releases/2026.12.02.1.json";
import harnessCveFixRelease from "../../../provisioner-releases/2026.12.01.2.json";
import launchSpeedRelease from "../../../provisioner-releases/2026.12.01.1.json";
import perfRuntimeRelease from "../../../provisioner-releases/2026.11.30.1.json";
import stockQgaRelease from "../../../provisioner-releases/2026.11.29.3.json";
import hermesReconnectRelease from "../../../provisioner-releases/2026.11.29.2.json";
import singleRequestIngressRelease from "../../../provisioner-releases/2026.11.29.1.json";
import canaryMemoryQaCloneRelease from "../../../provisioner-releases/2026.11.28.3.json";
import canaryMemoryOvercommitRelease from "../../../provisioner-releases/2026.11.28.2.json";
import hermesGuestPhaseRelease from "../../../provisioner-releases/2026.11.28.1.json";
import standbyDescriptionRelease from "../../../provisioner-releases/2026.11.27.7.json";
import preparedRuntimeRelease from "../../../provisioner-releases/2026.11.27.6.json";
import hermesStandbyRelease from "../../../provisioner-releases/2026.11.27.5.json";
import guestBootRelease from "../../../provisioner-releases/2026.11.27.4.json";
import admissionReaderRelease from "../../../provisioner-releases/2026.11.27.3.json";
import hermesBakeRelease from "../../../provisioner-releases/2026.11.27.2.json";
import hermesDiagnosticsRelease from "../../../provisioner-releases/2026.11.27.1.json";
import catalogDigestRelease from "../../../provisioner-releases/2026.11.26.1.json";
import settledWakeRelease from "../../../provisioner-releases/2026.11.25.2.json";
import allocationLockRelease from "../../../provisioner-releases/2026.11.25.1.json";
import appSubpathGatewayRelease from "../../../provisioner-releases/2026.11.23.1.json";
import staleFailedUnitsRelease from "../../../provisioner-releases/2026.11.22.3.json";
import agentZeroSyncRelease from "../../../provisioner-releases/2026.11.22.2.json";
import desktopConnectionRelease from "../../../provisioner-releases/2026.11.22.1.json";
import directSigninRelease from "../../../provisioner-releases/2026.11.21.1.json";
import catalogStackRuntimeRelease from "../../../provisioner-releases/2026.11.20.5.json";
import catalogStackRelease from "../../../provisioner-releases/2026.11.20.4.json";
import universalCatalogHardenedRelease from "../../../provisioner-releases/2026.11.20.3.json";
import universalCatalogRelease from "../../../provisioner-releases/2026.11.20.2.json";
import cliTransportRelease from "../../../provisioner-releases/2026.11.20.1.json";
import xpraBrowserRelease from "../../../provisioner-releases/2026.11.19.1.json";
import cliConnectorRelease from "../../../provisioner-releases/2026.11.18.5.json";
import noBootUpgradeRelease from "../../../provisioner-releases/2026.11.18.4.json";
import snapFreeBootRelease from "../../../provisioner-releases/2026.11.18.3.json";
import emptyModeRelease from "../../../provisioner-releases/2026.11.18.2.json";
import veniceChatRelease from "../../../provisioner-releases/2026.11.18.1.json";
import installReasonRelease from "../../../provisioner-releases/2026.11.17.9.json";
import readinessRelease from "../../../provisioner-releases/2026.11.17.8.json";
import basePathRelease from "../../../provisioner-releases/2026.11.17.7.json";
import presetRelease from "../../../provisioner-releases/2026.11.17.6.json";
import tgApplyRelease from "../../../provisioner-releases/2026.11.17.5.json";
import launchFixesRelease from "../../../provisioner-releases/2026.11.17.4.json";
import agentZeroUsrEnvRelease from "../../../provisioner-releases/2026.11.17.3.json";
import agentZeroSettingsRelease from "../../../provisioner-releases/2026.11.17.2.json";
import latestAgentsRelease from "../../../provisioner-releases/2026.11.17.1.json";
import usrPluginsRelease from "../../../provisioner-releases/2026.11.15.7.json";
import productionAgentZeroHotfixRelease from "../../../provisioner-releases/2026.11.15.8.json";
import watchdogRelease from "../../../provisioner-releases/2026.11.15.6.json";
import lockFdRelease from "../../../provisioner-releases/2026.11.15.5.json";
import resilienceRelease from "../../../provisioner-releases/2026.11.15.3.json";
import stateImportRelease from "../../../provisioner-releases/2026.11.15.2.json";
import a0EntryFallbackRelease from "../../../provisioner-releases/2026.11.15.1.json";
import connectLinksRelease from "../../../provisioner-releases/2026.11.14.1.json";

import connectGrantsRelease from "../../../provisioner-releases/2026.11.13.6.json";
import discordDoorbellRelease from "../../../provisioner-releases/2026.11.13.5.json";
import doorbellRelease from "../../../provisioner-releases/2026.11.13.4.json";
import hostCredentialRelease from "../../../provisioner-releases/2026.11.13.3.json";
import hostIngressStartRelease from "../../../provisioner-releases/2026.11.13.2.json";
import wakeProxyRelease from "../../../provisioner-releases/2026.11.13.1.json";
import nuphosRelease from "../../../provisioner-releases/2026.11.12.5.json";
import openbotRelease from "../../../provisioner-releases/2026.11.12.4.json";
import restorePointsRelease from "../../../provisioner-releases/2026.11.12.3.json";
import gitGuardRelease from "../../../provisioner-releases/2026.11.12.2.json";
import hermesModelRelease from "../../../provisioner-releases/2026.11.12.1.json";
import webappRelease from "../../../provisioner-releases/2026.11.11.7.json";
import libatomicRelease from "../../../provisioner-releases/2026.11.11.6.json";
import gatewayRelease from "../../../provisioner-releases/2026.11.11.5.json";
import hermesRelease from "../../../provisioner-releases/2026.11.11.4.json";
import chatEffortRelease from "../../../provisioner-releases/2026.11.11.3.json";
import chromePinRelease from "../../../provisioner-releases/2026.11.11.2.json";
import browserViewRelease from "../../../provisioner-releases/2026.11.11.1.json";
import deepseekModelRelease from "../../../provisioner-releases/2026.11.10.5.json";
import linuxServerRelease from "../../../provisioner-releases/2026.11.10.4.json";
import freshnessRelease from "../../../provisioner-releases/2026.11.10.3.json";
import creditsRelease from "../../../provisioner-releases/2026.11.10.2.json";
import hardeningRelease from "../../../provisioner-releases/2026.11.10.1.json";
import clipboardRelease from "../../../provisioner-releases/2026.11.03.1.json";
import appUpdateRelease from "../../../provisioner-releases/2026.10.20.2.json";
import ownedUpdateRelease from "../../../provisioner-releases/2026.10.20.1.json";
import claudeAppRelease from "../../../provisioner-releases/2026.10.07.1.json";
import terminalFollowupsRelease from "../../../provisioner-releases/2026.09.24.4.json";
import terminalSocketsRelease from "../../../provisioner-releases/2026.09.24.3.json";
import persistentSessionsRelease from "../../../provisioner-releases/2026.09.24.2.json";
import detachedRunsRelease from "../../../provisioner-releases/2026.09.24.1.json";
import desktopPlannerRelease from "../../../provisioner-releases/2026.09.22.2.json";
import activityTracingRelease from "../../../provisioner-releases/2026.09.22.1.json";
import capacityRelease from "../../../provisioner-releases/2026.09.15.2.json";
import omarchyCursorRelease from "../../../provisioner-releases/2026.09.21.1.json";
import priorFifteenRelease from "../../../provisioner-releases/2026.09.15.1.json";
import handoffReductionRelease from "../../../provisioner-releases/2026.09.08.3.json";
import handoffLatencyRelease from "../../../provisioner-releases/2026.09.08.2.json";
import firstFrameRelease from "../../../provisioner-releases/2026.09.08.1.json";
import densityRelease from "../../../provisioner-releases/2026.09.07.1.json";
import scalingRelease from "../../../provisioner-releases/2026.09.06.4.json";
import transferRelease from "../../../provisioner-releases/2026.09.06.3.json";
import preparedRelease from "../../../provisioner-releases/2026.09.06.2.json";
import editorRelease from "../../../provisioner-releases/2026.09.06.1.json";
import ownershipRelease from "../../../provisioner-releases/2026.09.05.10.json";
import workspaceRelease from "../../../provisioner-releases/2026.09.05.9.json";
import coldStartRelease from "../../../provisioner-releases/2026.09.05.8.json";
import framingRelease from "../../../provisioner-releases/2026.09.05.7.json";
import desktopWorkerRelease from "../../../provisioner-releases/2026.09.05.6.json";
import alignedDesktopRelease from "../../../provisioner-releases/2026.09.05.5.json";
import sessionBindingRelease from "../../../provisioner-releases/2026.09.05.4.json";
import symlinkIdentityRelease from "../../../provisioner-releases/2026.09.05.3.json";
import specialModesRelease from "../../../provisioner-releases/2026.09.05.2.json";
import desktopIdentityRelease from "../../../provisioner-releases/2026.09.05.1.json";
import desktopReconnectRelease from "../../../provisioner-releases/2026.09.04.4.json";
import controlProtectionRelease from "../../../provisioner-releases/2026.09.04.3.json";
import credentialRotationRelease from "../../../provisioner-releases/2026.09.04.2.json";
import desktopResizeRelease from "../../../provisioner-releases/2026.09.04.1.json";
import selkiesImageRelease from "../../../provisioner-releases/2026.09.03.2.json";
import currentDesktopRelease from "../../../provisioner-releases/2026.09.03.1.json";
import desktopBaseRelease from "../../../provisioner-releases/2026.09.02.8.json";
import linuxDesktopPredecessorRelease from "../../../provisioner-releases/2026.09.02.7.json";
import sourceHygieneRelease from "../../../provisioner-releases/2026.09.02.6.json";
import publicSourceRelease from "../../../provisioner-releases/2026.09.02.5.json";
import qgaBootstrapRelease from "../../../provisioner-releases/2026.09.02.4.json";
import qgaSshRelease from "../../../provisioner-releases/2026.09.02.3.json";
import lifecycleSshRelease from "../../../provisioner-releases/2026.09.02.2.json";
import proxmoxHandoffRelease from "../../../provisioner-releases/2026.09.02.1.json";
import lastRelease from "../../../provisioner-releases/2026.09.01.9.json";
import previousRelease from "../../../provisioner-releases/2026.09.01.8.json";
import olderRelease from "../../../provisioner-releases/2026.09.01.7.json";
import legacyRelease from "../../../provisioner-releases/2026.09.01.6.json";
import earliestRelease from "../../../provisioner-releases/2026.09.01.5.json";
import oldestRelease from "../../../provisioner-releases/2026.09.01.4.json";
import priorRelease from "../../../provisioner-releases/2026.09.01.3.json";
import firstRelease from "../../../provisioner-releases/2026.09.01.2.json";
import initialRelease from "../../../provisioner-releases/2026.09.01.1.json";
import historicalRelease from "../../../provisioner-releases/2026.08.31.4.json";
import { parseProviderNativeAccess, parseProviderNativeWorkerIdentity,
  type ProviderNativeAccess, type ProviderNativeWorkerIdentity } from "./provider-native-worker";

const closure = new Set(["deepseek-harness/bux-hivra-chat.service", "deepseek-harness/install-native.py", "deepseek-harness/service-owner.py"]);
const gatewayTargets = new Map<string, string>([
  ...["server.js", "llm-application.js", "guarded-files.cjs", "agent-zero-editor.cjs", "index.html", "app.js"].map(name => [`hivra-chat/${name}`, name] as const),
  ...["native-broker.cjs", "gateway-policy.cjs", "runtime-process.cjs"].map(name => [`deepseek-harness/${name}`, `deepseek-harness/${name}`] as const),
]);
const DEEPSEEK_IMPORT_STATE_VERSIONS = ["2026.11.17.6", "2026.11.17.7", "2026.11.17.8", "2026.11.17.9", "2026.11.18.1", "2026.11.18.2", "2026.11.18.3", "2026.11.18.4", "2026.11.18.5", "2026.11.19.1", "2026.11.20.1", "2026.11.20.2", "2026.11.20.3", "2026.11.20.4", "2026.11.20.5", "2026.11.21.1", "2026.11.22.1", "2026.11.22.2", "2026.11.22.3", "2026.11.23.1", "2026.11.25.1", "2026.11.25.2", "2026.11.26.1", "2026.11.27.1", "2026.11.27.2", "2026.11.27.3", "2026.11.27.4", "2026.11.27.5", "2026.11.27.6", "2026.11.27.7", "2026.11.28.1", "2026.11.28.2", "2026.11.28.3", "2026.11.29.1", "2026.11.29.2", "2026.11.29.3", "2026.11.30.1", "2026.12.01.1", "2026.12.01.2", "2026.12.02.1", "2026.12.02.2", "2026.12.02.3", "2026.12.02.4", "2026.12.03.1", "2026.12.03.2", "2026.12.07.1", "2026.12.12.1", "2026.12.13.1", "2026.12.16.1", "2026.12.16.2", "2026.12.17.1", "2026.12.17.2", "2026.12.29.1", "2026.12.29.2", "2027.01.02.1"] as const;
function releaseRows(release: typeof currentRelease) {
  const rows = release.files.filter(file => closure.has(file.path)).map(file => [file.path, file.sha256, file.bytes,
    file.path.endsWith(".sh") ? 0o700 : 0o600] as const).sort((a, b) => a[0].localeCompare(b[0]));
  // server.js has required import-state.cjs at start since 2026.11.15.2, but the
  // DeepSeek gateway only installs it from 2026.11.17.6 (older gateways never started).
  const targets = (DEEPSEEK_IMPORT_STATE_VERSIONS as readonly string[]).includes(release.version)
    ? new Map([...gatewayTargets, ["hivra-chat/import-state.cjs", "import-state.cjs"]]) : gatewayTargets;
  const gatewayRows = release.files.filter(file => targets.has(file.path))
    .map(file => [targets.get(file.path)!, file.sha256, file.bytes, 0o644] as const)
    .sort((a, b) => a[0].localeCompare(b[0]));
  return { rows, gatewayRows };
}
const Receipt = z.discriminatedUnion("ready", [
  z.object({ version: z.literal(1), ready: z.literal(true), identity: z.unknown(), access: z.unknown(),
    sessionCookie: z.string().regex(/^__Host-hivra_auth=[a-f0-9]{64}$/),
    invocationId: z.string().regex(/^[a-f0-9]{32}$/).refine(value => value !== "0".repeat(32)) }).strict(),
  z.object({ version: z.literal(1), ready: z.literal(false), identity: z.unknown(), access: z.unknown(),
    reason: z.enum(["installer_unverified", "service_unverified", "authentication_unverified", "native_unavailable"]) }).strict(),
]);
export type ProviderNativeRuntimeProbe = { identity: ProviderNativeWorkerIdentity; access: ProviderNativeAccess };
export type ProviderNativeRuntimeReceipt = z.infer<typeof Receipt>;
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function checked(input: ProviderNativeRuntimeProbe) {
  const identity = parseProviderNativeWorkerIdentity(input.identity), access = parseProviderNativeAccess(input.access);
  const release = identity.bundle.provisionerVersion === "2027.01.02.1"
    ? currentRelease
    : identity.bundle.provisionerVersion === "2026.12.29.2" ? zswapAdmissionRelease
    : identity.bundle.provisionerVersion === "2026.12.29.1" ? encryptedLockdownRelease
    : identity.bundle.provisionerVersion === "2026.12.17.2" ? wave1HardeningRelease
    : identity.bundle.provisionerVersion === "2026.12.17.1" ? crossRuntimeGatewayRelease
    : identity.bundle.provisionerVersion === "2026.12.16.2" ? agentZeroResilienceRelease
    : identity.bundle.provisionerVersion === "2026.12.16.1" ? agentZeroDesktopRelease
    : identity.bundle.provisionerVersion === "2026.12.13.1" ? desktopCookieRelease
    : identity.bundle.provisionerVersion === "2026.12.12.1" ? hermesProxyKeepaliveRelease
    : identity.bundle.provisionerVersion === "2026.12.07.1" ? crossSpawnFixRelease
    : identity.bundle.provisionerVersion === "2026.12.03.2" ? containerSandboxRelease
    : identity.bundle.provisionerVersion === "2026.12.03.1" ? auditHardeningRelease
    : identity.bundle.provisionerVersion === "2026.12.02.4" ? authHardeningRelease
    : identity.bundle.provisionerVersion === "2026.12.02.3" ? catalogPortRangeRelease
    : identity.bundle.provisionerVersion === "2026.12.02.2" ? callbackHeaderRelease
    : identity.bundle.provisionerVersion === "2026.12.02.1" ? provisionerTurboRelease
    : identity.bundle.provisionerVersion === "2026.12.01.2" ? harnessCveFixRelease
    : identity.bundle.provisionerVersion === "2026.12.01.1" ? launchSpeedRelease
    : identity.bundle.provisionerVersion === "2026.11.30.1" ? perfRuntimeRelease
    : identity.bundle.provisionerVersion === "2026.11.29.3" ? stockQgaRelease
    : identity.bundle.provisionerVersion === "2026.11.29.2" ? hermesReconnectRelease
    : identity.bundle.provisionerVersion === "2026.11.29.1" ? singleRequestIngressRelease
    : identity.bundle.provisionerVersion === "2026.11.28.3" ? canaryMemoryQaCloneRelease
    : identity.bundle.provisionerVersion === "2026.11.28.2" ? canaryMemoryOvercommitRelease
    : identity.bundle.provisionerVersion === "2026.11.28.1" ? hermesGuestPhaseRelease
    : identity.bundle.provisionerVersion === "2026.11.27.7" ? standbyDescriptionRelease
    : identity.bundle.provisionerVersion === "2026.11.27.6" ? preparedRuntimeRelease
    : identity.bundle.provisionerVersion === "2026.11.27.5" ? hermesStandbyRelease
    : identity.bundle.provisionerVersion === "2026.11.27.4" ? guestBootRelease
    : identity.bundle.provisionerVersion === "2026.11.27.3" ? admissionReaderRelease
    : identity.bundle.provisionerVersion === "2026.11.27.2" ? hermesBakeRelease
    : identity.bundle.provisionerVersion === "2026.11.27.1" ? hermesDiagnosticsRelease
    : identity.bundle.provisionerVersion === "2026.11.26.1" ? catalogDigestRelease
    : identity.bundle.provisionerVersion === "2026.11.25.2" ? settledWakeRelease
    : identity.bundle.provisionerVersion === "2026.11.25.1" ? allocationLockRelease
    : identity.bundle.provisionerVersion === "2026.11.23.1"
    ? appSubpathGatewayRelease
    : identity.bundle.provisionerVersion === "2026.11.22.3"
    ? staleFailedUnitsRelease
    : identity.bundle.provisionerVersion === "2026.11.22.2"
    ? agentZeroSyncRelease
    : identity.bundle.provisionerVersion === "2026.11.22.1"
    ? desktopConnectionRelease
    : identity.bundle.provisionerVersion === "2026.11.21.1"
    ? directSigninRelease
    : identity.bundle.provisionerVersion === "2026.11.20.5"
    ? catalogStackRuntimeRelease
    : identity.bundle.provisionerVersion === "2026.11.20.4"
    ? catalogStackRelease
    : identity.bundle.provisionerVersion === "2026.11.20.3"
    ? universalCatalogHardenedRelease
    : identity.bundle.provisionerVersion === "2026.11.20.2"
    ? universalCatalogRelease
    : identity.bundle.provisionerVersion === "2026.11.20.1"
    ? cliTransportRelease
    : identity.bundle.provisionerVersion === "2026.11.19.1"
    ? xpraBrowserRelease
    : identity.bundle.provisionerVersion === "2026.11.18.5"
    ? cliConnectorRelease
    : identity.bundle.provisionerVersion === "2026.11.18.4"
    ? noBootUpgradeRelease
    : identity.bundle.provisionerVersion === "2026.11.18.3"
    ? snapFreeBootRelease
    : identity.bundle.provisionerVersion === "2026.11.18.2"
    ? emptyModeRelease
    : identity.bundle.provisionerVersion === "2026.11.18.1"
    ? veniceChatRelease
    : identity.bundle.provisionerVersion === "2026.11.17.9"
    ? installReasonRelease
    : identity.bundle.provisionerVersion === "2026.11.17.8"
    ? readinessRelease
    : identity.bundle.provisionerVersion === "2026.11.17.7"
    ? basePathRelease
    : identity.bundle.provisionerVersion === "2026.11.17.6"
    ? presetRelease
    : identity.bundle.provisionerVersion === "2026.11.17.5"
    ? tgApplyRelease
    : identity.bundle.provisionerVersion === "2026.11.17.4"
    ? launchFixesRelease
    : identity.bundle.provisionerVersion === "2026.11.17.3"
    ? agentZeroUsrEnvRelease
    : identity.bundle.provisionerVersion === "2026.11.17.2"
    ? agentZeroSettingsRelease
    : identity.bundle.provisionerVersion === "2026.11.17.1"
    ? latestAgentsRelease
    : identity.bundle.provisionerVersion === "2026.11.15.8"
    ? productionAgentZeroHotfixRelease
    : identity.bundle.provisionerVersion === "2026.11.15.7"
    ? usrPluginsRelease
    : identity.bundle.provisionerVersion === "2026.11.15.6"
    ? watchdogRelease
    : identity.bundle.provisionerVersion === "2026.11.15.5"
      ? lockFdRelease
    : identity.bundle.provisionerVersion === "2026.11.15.3"
      ? resilienceRelease
    : identity.bundle.provisionerVersion === "2026.11.15.2"
      ? stateImportRelease
    : identity.bundle.provisionerVersion === "2026.11.15.1"
      ? a0EntryFallbackRelease
    : identity.bundle.provisionerVersion === "2026.11.14.1"
      ? connectLinksRelease
    : identity.bundle.provisionerVersion === "2026.11.13.6"
      ? connectGrantsRelease
    : identity.bundle.provisionerVersion === "2026.11.13.5"
      ? discordDoorbellRelease
    : identity.bundle.provisionerVersion === "2026.11.13.4"
      ? doorbellRelease
    : identity.bundle.provisionerVersion === "2026.11.13.3"
      ? hostCredentialRelease
    : identity.bundle.provisionerVersion === "2026.11.13.2"
      ? hostIngressStartRelease
    : identity.bundle.provisionerVersion === "2026.11.13.1"
      ? wakeProxyRelease
    : identity.bundle.provisionerVersion === "2026.11.12.5"
      ? nuphosRelease
    : identity.bundle.provisionerVersion === "2026.11.12.4"
      ? openbotRelease
    : identity.bundle.provisionerVersion === "2026.11.12.3"
      ? restorePointsRelease
    : identity.bundle.provisionerVersion === "2026.11.12.2"
      ? gitGuardRelease
    : identity.bundle.provisionerVersion === "2026.11.12.1"
      ? hermesModelRelease
    : identity.bundle.provisionerVersion === "2026.11.11.7"
      ? webappRelease
    : identity.bundle.provisionerVersion === "2026.11.11.6"
      ? libatomicRelease
    : identity.bundle.provisionerVersion === "2026.11.11.5"
      ? gatewayRelease
    : identity.bundle.provisionerVersion === "2026.11.11.4"
      ? hermesRelease
    : identity.bundle.provisionerVersion === "2026.11.11.3"
      ? chatEffortRelease
    : identity.bundle.provisionerVersion === "2026.11.11.2"
      ? chromePinRelease
    : identity.bundle.provisionerVersion === "2026.11.11.1"
      ? browserViewRelease
    : identity.bundle.provisionerVersion === "2026.11.10.5"
      ? deepseekModelRelease
    : identity.bundle.provisionerVersion === "2026.11.10.4"
      ? linuxServerRelease
    : identity.bundle.provisionerVersion === "2026.11.10.3"
      ? freshnessRelease
    : identity.bundle.provisionerVersion === "2026.11.10.2"
      ? creditsRelease
    : identity.bundle.provisionerVersion === "2026.11.10.1"
      ? hardeningRelease
    : identity.bundle.provisionerVersion === "2026.11.03.1"
      ? clipboardRelease
    : identity.bundle.provisionerVersion === "2026.10.20.2"
      ? appUpdateRelease
    : identity.bundle.provisionerVersion === "2026.10.20.1"
      ? ownedUpdateRelease
    : identity.bundle.provisionerVersion === "2026.10.07.1"
      ? claudeAppRelease
    : identity.bundle.provisionerVersion === "2026.09.24.4"
      ? terminalFollowupsRelease
    : identity.bundle.provisionerVersion === "2026.09.24.3"
      ? terminalSocketsRelease
    : identity.bundle.provisionerVersion === "2026.09.24.2"
      ? persistentSessionsRelease
    : identity.bundle.provisionerVersion === "2026.09.24.1"
      ? detachedRunsRelease
    : identity.bundle.provisionerVersion === "2026.09.22.2"
      ? desktopPlannerRelease
    : identity.bundle.provisionerVersion === "2026.09.22.1"
      ? activityTracingRelease
    : identity.bundle.provisionerVersion === "2026.09.21.1"
      ? omarchyCursorRelease
    : identity.bundle.provisionerVersion === "2026.09.15.2"
      ? capacityRelease
    : identity.bundle.provisionerVersion === "2026.09.15.1"
      ? priorFifteenRelease
    : identity.bundle.provisionerVersion === "2026.09.08.3"
      ? handoffReductionRelease
    : identity.bundle.provisionerVersion === "2026.09.08.2"
      ? handoffLatencyRelease
    : identity.bundle.provisionerVersion === "2026.09.08.1"
      ? firstFrameRelease
    : identity.bundle.provisionerVersion === "2026.09.07.1"
      ? densityRelease
    : identity.bundle.provisionerVersion === "2026.09.06.4"
      ? scalingRelease
    : identity.bundle.provisionerVersion === "2026.09.06.3"
      ? transferRelease
    : identity.bundle.provisionerVersion === "2026.09.06.2"
      ? preparedRelease
    : identity.bundle.provisionerVersion === "2026.09.06.1"
      ? editorRelease
    : identity.bundle.provisionerVersion === "2026.09.05.10"
      ? ownershipRelease
    : identity.bundle.provisionerVersion === "2026.09.05.9"
      ? workspaceRelease
    : identity.bundle.provisionerVersion === "2026.09.05.8"
      ? coldStartRelease
    : identity.bundle.provisionerVersion === "2026.09.05.7"
      ? framingRelease
    : identity.bundle.provisionerVersion === "2026.09.05.6"
      ? desktopWorkerRelease
    : identity.bundle.provisionerVersion === "2026.09.05.5"
      ? alignedDesktopRelease
    : identity.bundle.provisionerVersion === "2026.09.05.4"
      ? sessionBindingRelease
    : identity.bundle.provisionerVersion === "2026.09.05.3"
      ? symlinkIdentityRelease
    : identity.bundle.provisionerVersion === "2026.09.05.2"
      ? specialModesRelease
    : identity.bundle.provisionerVersion === "2026.09.05.1"
      ? desktopIdentityRelease
    : identity.bundle.provisionerVersion === "2026.09.04.4"
      ? desktopReconnectRelease
    : identity.bundle.provisionerVersion === "2026.09.04.3"
      ? controlProtectionRelease
    : identity.bundle.provisionerVersion === "2026.09.04.2"
      ? credentialRotationRelease
    : identity.bundle.provisionerVersion === "2026.09.04.1"
      ? desktopResizeRelease
    : identity.bundle.provisionerVersion === "2026.09.03.2"
      ? selkiesImageRelease
    : identity.bundle.provisionerVersion === "2026.09.03.1"
      ? currentDesktopRelease
    : identity.bundle.provisionerVersion === "2026.09.02.8"
      ? desktopBaseRelease
    : identity.bundle.provisionerVersion === "2026.09.02.7"
      ? linuxDesktopPredecessorRelease
      : identity.bundle.provisionerVersion === "2026.09.02.6"
      ? sourceHygieneRelease
      : identity.bundle.provisionerVersion === "2026.09.02.5"
      ? publicSourceRelease
      : identity.bundle.provisionerVersion === "2026.09.02.4"
        ? qgaBootstrapRelease
        : identity.bundle.provisionerVersion === "2026.09.02.3"
          ? qgaSshRelease
        : identity.bundle.provisionerVersion === "2026.09.02.2"
          ? lifecycleSshRelease
          : identity.bundle.provisionerVersion === "2026.09.02.1"
            ? proxmoxHandoffRelease
            : identity.bundle.provisionerVersion === "2026.09.01.9"
              ? lastRelease
              : identity.bundle.provisionerVersion === "2026.09.01.8"
                ? previousRelease
                : identity.bundle.provisionerVersion === "2026.09.01.7"
                  ? olderRelease
                  : identity.bundle.provisionerVersion === "2026.09.01.6"
                    ? legacyRelease
                    : identity.bundle.provisionerVersion === "2026.09.01.5"
                      ? earliestRelease
                      : identity.bundle.provisionerVersion === "2026.09.01.4"
                        ? oldestRelease
                        : identity.bundle.provisionerVersion === "2026.09.01.3"
                          ? priorRelease
                          : identity.bundle.provisionerVersion === "2026.09.01.2"
                            ? firstRelease
                            : identity.bundle.provisionerVersion === "2026.09.01.1"
                              ? initialRelease
                              : identity.bundle.provisionerVersion === "2026.08.31.4" ? historicalRelease : null;
  if (!release) throw new Error("Unsafe native gateway release");
  const { rows, gatewayRows } = releaseRows(release);
  return { identity, access, origin: `https://${access.hostname}`, rows, gatewayRows,
    closureSha256: hash(JSON.stringify(rows) + "\n") };
}

/** Fixed read-only ownership/readiness recipe for an installed native service.
 * It validates and imports only the retained, identity-hashed controller
 * closure. The sole mutation is one normal in-memory gateway session, minted
 * locally from the box key and returned as an opaque cookie; no key leaves SSH.
 */
export function buildProviderNativeRuntimeProbe(input: ProviderNativeRuntimeProbe) {
  let expected: ReturnType<typeof checked>;
  try { expected = checked(input); if (expected.closureSha256 !== expected.identity.nativeCleanup.closureSha256) throw new Error(); }
  catch { throw new Error("Invalid provider native runtime probe"); }
  const encoded = Buffer.from(JSON.stringify(expected)).toString("base64");
  const script = `import base64, fcntl, hashlib, http.client, importlib.util, json, os, pwd, re, stat, sys
EXPECTED=json.loads(base64.b64decode("${encoded}",validate=True)); ROOT="/var/lib/hivra/provider-install"; NATIVE=ROOT+"/native-cleanup"; MAX=1048576
def unique(pairs):
 out={}
 for k,v in pairs:
  if k in out: raise ValueError()
  out[k]=v
 return out
def directory(path,uid):
 s=os.lstat(path)
 if not stat.S_ISDIR(s.st_mode) or s.st_uid!=uid or s.st_mode&0o022: raise ValueError()
def read(path,uid,mode,limit):
 fd=os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try:
  s=os.fstat(fd)
  if not stat.S_ISREG(s.st_mode) or s.st_uid!=uid or s.st_nlink!=1 or stat.S_IMODE(s.st_mode)!=mode or s.st_size>limit: raise ValueError()
  raw=os.read(fd,limit+1)
  if len(raw)>limit: raise ValueError()
  return raw
 finally: os.close(fd)
def decode(raw): return json.loads(raw,object_pairs_hook=unique)
def request(method,path,headers=None,body=None,limit=8192):
 c=http.client.HTTPConnection("127.0.0.1",8080,timeout=1)
 try:
  c.request(method,path,body=body,headers=headers or {}); r=c.getresponse(); raw=r.read(limit+1)
  if len(raw)>limit: raise ValueError()
  values={}
  for k,v in r.getheaders():
   key=k.lower()
   if key in values: raise ValueError()
   values[key]=v
  return r.status,values,raw
 finally: c.close()
result={"version":1,"ready":False,"identity":EXPECTED["identity"],"access":EXPECTED["access"]}; reason="installer_unverified"
try:
 for path in ("/","/etc","/etc/hivra","/var","/var/lib","/var/lib/hivra",ROOT,NATIVE): directory(path,0)
 identity=decode(read(ROOT+"/identity.json",0,0o600,8192)); finished=decode(read(ROOT+"/result.json",0,0o600,8192))
 if identity!=EXPECTED["identity"] or finished!={"identity":identity,"exitCode":0}: raise ValueError()
 manifest=decode(read(ROOT+"/manifest.json",0,0o600,131072)); actual=[]
 if not isinstance(manifest,list): raise ValueError()
 for item in manifest:
  if not isinstance(item,dict) or set(item)!={"path","sha256","size","mode"}: raise ValueError()
  actual.append([item["path"],item["sha256"],item["size"],item["mode"]])
 if hashlib.sha256(json.dumps(actual,separators=(",",":")).encode()).hexdigest()!=identity["bundle"]["bundleSha256"]: raise ValueError()
 wanted=EXPECTED["rows"]
 if [row for row in actual if row[0] in [item[0] for item in wanted]]!=wanted or hashlib.sha256((json.dumps(wanted,separators=(",",":"))+"\\n").encode()).hexdigest()!=EXPECTED["closureSha256"]: raise ValueError()
 if sorted(os.listdir(NATIVE))!=sorted(os.path.basename(row[0]) for row in wanted): raise ValueError()
 for name,digest,size,mode in wanted:
  raw=read(NATIVE+"/"+os.path.basename(name),0,mode,size)
  if len(raw)!=size or hashlib.sha256(raw).hexdigest()!=digest: raise ValueError()
 gateway="/opt/hivra/deepseek-gateway"; directory("/opt",0); directory("/opt/hivra",0); directory(gateway,0); directory(gateway+"/deepseek-harness",0)
 top=sorted(name for name,_,_,_ in EXPECTED["gatewayRows"] if "/" not in name)+["deepseek-harness"]
 nested=sorted(name.split("/",1)[1] for name,_,_,_ in EXPECTED["gatewayRows"] if "/" in name)
 if sorted(os.listdir(gateway))!=sorted(top) or sorted(os.listdir(gateway+"/deepseek-harness"))!=nested: raise ValueError()
 for name,digest,size,mode in EXPECTED["gatewayRows"]:
  raw=read(gateway+"/"+name,0,mode,size)
  if len(raw)!=size or hashlib.sha256(raw).hexdigest()!=digest: raise ValueError()
 lock=os.open(ROOT+"/manager.lock",os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
 try: fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
 except: os.close(lock); raise
 reason="service_unverified"
 try:
  install_spec=importlib.util.spec_from_file_location("hivra_native_readiness_install",NATIVE+"/install-native.py"); installer=importlib.util.module_from_spec(install_spec); install_spec.loader.exec_module(installer)
  installer.verified_existing()
  spec=importlib.util.spec_from_file_location("hivra_native_readiness_owner",NATIVE+"/service-owner.py"); owner=importlib.util.module_from_spec(spec); spec.loader.exec_module(owner)
  before=owner.verify_running()
  user=pwd.getpwnam("bux"); directory("/home",0); directory("/home/bux",user.pw_uid); directory("/home/bux/.hivra",user.pw_uid)
  token=read("/home/bux/.hivra/api-token",user.pw_uid,0o600,65).decode("ascii").strip()
  kind=read("/home/bux/.hivra/agent-kind",user.pw_uid,0o600,64).decode("ascii").strip()
  config=decode(read("/etc/hivra/deepseek-native.json",0,0o644,1024))
  if not re.fullmatch(r"[a-f0-9]{64}",token) or kind!="deepseek-harness" or config!={"version":1,"publicOrigin":EXPECTED["origin"]}: raise ValueError()
  reason="authentication_unverified"
  host={"Host":EXPECTED["access"]["hostname"],"Origin":EXPECTED["origin"],"Content-Type":"application/x-www-form-urlencoded"}
  body=("token="+token+"&destination=%2F").encode("ascii"); status,headers,_=request("POST","/auth/bootstrap",host,body)
  if status!=303 or headers.get("location")!="/" or headers.get("cache-control")!="no-store" or headers.get("referrer-policy")!="no-referrer": raise ValueError()
  raw=headers.get("set-cookie",""); parts=[item.strip() for item in raw.split(";")]; pair=parts[0]
  expected_attrs=sorted(["path=/","httponly","secure","samesite=none","partitioned","max-age=43200"])
  if not re.fullmatch(r"__Host-hivra_auth=[a-f0-9]{64}",pair) or pair.endswith(token) or sorted(item.lower() for item in parts[1:])!=expected_attrs: raise ValueError()
  reason="native_unavailable"; session={"Host":EXPECTED["access"]["hostname"],"Origin":EXPECTED["origin"],"Cookie":pair}
  health=request("GET","/healthz",host)[0:3:2]; meta=request("GET","/api/meta",host)
  root=request("GET","/",session,limit=MAX); terminal=request("GET","/terminal/",session); box=request("GET","/box-terminal/",session); vnc=request("GET","/vnc/",session); management=request("GET","/api/browser/status",session)
  summary=decode(meta[2])
  if health!=(200,b"ok") or meta[0]!=200 or summary.get("agentKind")!="deepseek-harness" or summary.get("surfaceAuth")!="post-cookie-v1" or summary.get("nativeSurface")!="/" or summary.get("nativeReady") is not True: raise ValueError()
  if root[0]!=200 or b'<base href="/"' not in root[2] or any(value[0]!=200 for value in (terminal,box,vnc)) or management[0]!=401: raise ValueError()
  after=owner.verify_running()
  if before!=after: raise ValueError()
  result.update(ready=True,sessionCookie=pair,invocationId=before["invocationId"]); result.pop("reason",None)
 finally: os.close(lock)
except Exception: result["reason"]=reason
print("HIVRA_PROVIDER_NATIVE_RUNTIME_V1 "+json.dumps(result,separators=(",",":")),flush=True)
`;
  return { ...expected, script };
}

export function parseProviderNativeRuntimeReceipt(output: string, input: ProviderNativeRuntimeProbe): ProviderNativeRuntimeReceipt {
  try {
    const expected = checked(input), marker = "HIVRA_PROVIDER_NATIVE_RUNTIME_V1 ";
    if (Buffer.byteLength(output) > 16384 || !output.startsWith(marker) || !output.endsWith("\n")
      || output.indexOf("\n") !== output.length - 1 || output.includes("\r")) throw new Error();
    const value = Receipt.parse(JSON.parse(output.slice(marker.length)));
    if (JSON.stringify(parseProviderNativeWorkerIdentity(value.identity)) !== JSON.stringify(expected.identity)
      || JSON.stringify(parseProviderNativeAccess(value.access)) !== JSON.stringify(expected.access)) throw new Error();
    return value;
  } catch { throw new Error("Invalid provider native runtime receipt"); }
}
