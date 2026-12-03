import "server-only";

import { createHash } from "node:crypto";
import { z } from "zod";
import release from "../../../provisioner-releases/2026.12.03.2.json";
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
import priorCapacityRelease from "../../../provisioner-releases/2026.09.15.2.json";
import omarchyCursorRelease from "../../../provisioner-releases/2026.09.21.1.json";
import previousRelease from "../../../provisioner-releases/2026.09.08.3.json";
import priorFifteenRelease from "../../../provisioner-releases/2026.09.15.1.json";
import densityRelease from "../../../provisioner-releases/2026.09.07.1.json";
import scalingRelease from "../../../provisioner-releases/2026.09.06.4.json";
import transferRelease from "../../../provisioner-releases/2026.09.06.3.json";
import preparedRelease from "../../../provisioner-releases/2026.09.06.2.json";
import editorRelease from "../../../provisioner-releases/2026.09.06.1.json";
import ownershipRelease from "../../../provisioner-releases/2026.09.05.10.json";
import workspaceRelease from "../../../provisioner-releases/2026.09.05.9.json";
import coldStartRelease from "../../../provisioner-releases/2026.09.05.8.json";
import framingRelease from "../../../provisioner-releases/2026.09.05.7.json";
import priorRelease from "../../../provisioner-releases/2026.09.05.6.json";
import type { PortableProvisionerBundleAsset } from "./connection-preparation";
import type { FirstBootOperationScope } from "./first-boot-operations";
import { parseProviderGuestClock, providerGuestBundleManifest, providerGuestBundleReceipt,
  providerGuestBundleScopeSha256, type ProviderGuestClock } from "./provider-guest-bundle";
import { providerGuestWorkerRecipe } from "./provider-guest-worker-recipes";
import { parseProviderDesktopLaunch, type ProviderDesktopLaunch, type ProviderDesktopLaunchAuthority } from "./provider-desktop-launch-contract";

/** Staged, PRIVATE v3 desktop contract. Public launch and the default operation store
 * remain v1-only. The desktop SQL fence is separate: an adapter must acquire its
 * cleanup grant BEFORE fresh SSH and record proof against that captured grant.
 * Existing v1 recovery and historical release records deliberately stay intact.
 */
const VERSION = "2026.12.03.2";
const PROFILE = "desktop-owned-services-v1";
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const Uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const Digest = z.string().regex(/^[a-f0-9]{64}$/);
const closurePaths = ["remote-desktop/provider-service-owner.py"];
const rows = release.files.map(file => [file.path, file.sha256, file.bytes,
  file.path.endsWith(".sh") || ["hivra-browser-apply", "hivra-guest-ssh-known-hosts", "hivra-network-preflight", "hivra-tg-apply"].includes(file.path) ? 0o700 : 0o600] as const)
  .sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
const bundleSha256 = hash(JSON.stringify(rows));
// Python worker.encode adds a newline; the bundle manifest digest does not.
const closureSha256 = hash(JSON.stringify(rows.filter(row => closurePaths.includes(row[0]))) + "\n");
function identity(version: "2026.09.05.6" | "2026.09.05.7" | "2026.09.05.8" | "2026.09.05.9" | "2026.09.05.10" | "2026.09.06.1" | "2026.09.06.2" | "2026.09.06.3" | "2026.09.06.4" | "2026.09.07.1" | "2026.09.08.1" | "2026.09.08.2" | "2026.09.08.3" | "2026.09.15.1" | "2026.09.15.2" | "2026.09.21.1" | "2026.09.22.1" | "2026.09.22.2" | "2026.09.24.1" | "2026.09.24.2" | "2026.09.24.3" | "2026.09.24.4" | "2026.10.07.1" | "2026.10.20.1" | "2026.10.20.2" | "2026.11.03.1" | "2026.11.10.1" | "2026.11.10.2" | "2026.11.10.3" | "2026.11.10.4" | "2026.11.10.5" | "2026.11.11.1" | "2026.11.11.2" | "2026.11.11.3" | "2026.11.11.4" | "2026.11.11.5" | "2026.11.11.6" | "2026.11.11.7" | "2026.11.12.1" | "2026.11.12.2" | "2026.11.12.3" | "2026.11.12.4" | "2026.11.12.5" | "2026.11.13.1" | "2026.11.13.2" | "2026.11.13.3" | "2026.11.13.4" | "2026.11.13.5" | "2026.11.13.6" | "2026.11.14.1" | "2026.11.15.1" | "2026.11.15.2" | "2026.11.15.3" | "2026.11.15.5" | "2026.11.15.6" | "2026.11.15.7" | "2026.11.15.8" | "2026.11.17.1" | "2026.11.17.2" | "2026.11.17.3" | "2026.11.17.4" | "2026.11.17.5" | "2026.11.17.6" | "2026.11.17.7" | "2026.11.17.8" | "2026.11.17.9" | "2026.11.18.1" | "2026.11.18.2" | "2026.11.18.3" | "2026.11.18.4" | "2026.11.18.5" | "2026.11.19.1" | "2026.11.20.1" | "2026.11.20.2" | "2026.11.20.3" | "2026.11.20.4" | "2026.11.20.5" | "2026.11.21.1" | "2026.11.22.1" | "2026.11.22.2" | "2026.11.22.3" | "2026.11.23.1" | "2026.11.25.1" | "2026.11.25.2" | "2026.11.26.1" | "2026.11.27.1" | "2026.11.27.2" | "2026.11.27.3" | "2026.11.27.4" | "2026.11.27.5" | "2026.11.27.6" | "2026.11.27.7" | "2026.11.28.1" | "2026.11.28.2" | "2026.11.28.3" | "2026.11.29.1" | "2026.11.29.2" | "2026.11.29.3" | "2026.11.30.1" | "2026.12.01.1" | "2026.12.01.2" | "2026.12.02.1" | "2026.12.02.2" | "2026.12.02.3" | "2026.12.02.4" | "2026.12.03.1" | typeof VERSION, bundle: string) { return z.object({ version: z.literal(3), agentId: Uuid, operationId: Uuid,
  bundle: z.object({ version: z.literal(1), state: z.literal("bundle_installed"), scopeSha256: Digest,
    bundleSha256: z.literal(bundle), provisionerVersion: z.literal(version) }).strict(),
  desktopCleanup: z.object({ profile: z.literal(PROFILE), closureSha256: z.literal(closureSha256) }).strict(),
}).strict(); }
const CurrentIdentity = identity(VERSION, bundleSha256);
const Identity = z.union([CurrentIdentity,
  identity("2026.12.01.1", "534f64565b3acc920aad32ff3f724a55bfbfddf47ba30127ce969a10699682e9"),
  identity("2026.12.01.2", "ad50296fea750aedbaf24cc9341448b0667f244d4769cb1d741bc34639d46344"),
  identity("2026.12.02.1", "b3240b7026ac266075099b3edffccc75a31b0faeeeaf52dab70134c3aee162ab"),
  identity("2026.12.02.2", "146fe7dd040af446ac0ae2914f9a7227b45787ddff9ae7350278759448e6e008"),
  identity("2026.12.02.3", "9724645de59b3d170349baf2b54c850de126e043991a20e0e54835cb2d930676"),
  identity("2026.12.02.4", "be0c38d97ca2114dbaf9b43ad13c5f6a94511c06787aea59b261127934e9e2e6"),
  identity("2026.12.03.1", "d3bba8f34ed55b21b2faf55b4952c6d59209adc5ff2b2bbd4f5a6a959e0a16fe"),
  identity("2026.09.24.4", "3bc4df89f60582b8f9505e3ab9ee6b5a4a751a2633b2d709a1f4b12549fd3b49"),
  identity("2026.10.07.1", "bbebf7e4d12adbb75069b86f6eb9681d173066437d2b29ce49cff1250159a3d3"),
  identity("2026.10.20.1", "a2fc56f1a4cf4a1d66f17654c441b70c27cc18960c3e48c570b7032976cdde2e"),
  identity("2026.11.03.1", "7d2d002b3e312c953930a6c18a5dc4c03632d6b55d4877d944d8c52084050b86"),
  identity("2026.11.10.1", "e57d625db5e9f9b79d99f8a245a7f743ece2f7f1359d1a0a667a0d2918044c84"),
  identity("2026.11.10.2", "0236e50ffda2ef8f88c1334a6088f8e673c751263dc6184ab70ba37c9365b827"),
  identity("2026.11.10.3", "37a30a87d5ed9ff618242d741daecd389ca32ab34716eeb7936849f686e9f87e"),
  identity("2026.11.10.4", "83662174a473651d09b535b4deeca3e8342d6294eaa7efa17d18b3592ccc283e"),
  identity("2026.11.11.1", "977de3d5d95252312cd75847d9b7762aa25b738153c12b09f5797fc8a35c9bb7"),
  identity("2026.11.11.3", "b0a1ff631ab30fdda0c4ec5016a8c7d22888064134a82ae88594679c107b78e8"),
  identity("2026.11.11.4", "f5e0c408e47f9c1950da3e228bf4234be877ab613de966bfea7540da35daee45"),
  identity("2026.11.11.5", "e4c439b7e1590de448c204232543a1a9e2b0ca695efd652d79f934e38e97c5cf"),
  identity("2026.11.11.6", "f2148144fee2ab681d36c584d882198c8bded295c3f6375780919e113ad0ef86"),
  identity("2026.11.11.7", "880754711e2f8bd3d57eaa11b8dc1be47780de107214f610d2fbbe261d32eb0e"),
  identity("2026.11.12.1", "d79a91eccf3d7aacc65efe2fdbe55e00f564caabc24f0ff4c0a5a324985d8e1c"),
  identity("2026.11.12.2", "b42e5c39bbc4f7ce155816e8db4944a951a8040b1c4b80238df00ff575cd6737"),
  identity("2026.11.12.3", "12ea5f0465a901a5b27a6b780fa3f497bf26006346209f7a7028d2b413d1e1a9"),
  identity("2026.11.12.4", "65e603d9fa6930b1625be3bc89396286fa511f00df539eb99bc1a51554ffbba9"),
  identity("2026.11.12.5", "2732136b7f6a94d42356c295f5414c90127e35d0608ee8bc2f74c2e3f4188f71"),
  identity("2026.11.13.1", "19696e4692b2139538a76b2f2fbc5b78b15e83a8fa11cb271299183f9e9ca25d"),
  identity("2026.11.13.2", "c89d66209b3f2019a1f0fab017b8e8631c2e6426ec1bd66c22ada361ea8bc72b"),
  identity("2026.11.13.3", "f0e86fbe69ab3a44378010da7058df2bcdfe4375ad49cd7921325c2602c7b6c3"),
  identity("2026.11.13.4", "b5266ae6dc98bef2f4134be25ac540703d3a8e641e8129ddd02caaaa747e3716"),
  identity("2026.11.13.5", "c7c400fdd3009867c86ed21610c765f077b03e038f1ddcbec75966304ac5bd9f"),
  identity("2026.11.13.6", "e402a4a3b2359852034c43354eac986014db92f354f204ea13728edcbf073f25"),
  identity("2026.11.14.1", "03f424cd434b5142c8f482c67ad5b2a61787a5404a2cb8ec6a2ecd4fec72fd04"),
  identity("2026.11.15.1", "4729a8faca0ab45d854ad48423ee6d87bfb94e818ce27599817998fdf2ababd8"),
  identity("2026.11.15.2", "49a8f66e3fca1577e7932a2338de16e9c04d77bc9eb130ae81ccb7ac3a692cef"),
  identity("2026.11.15.3", "a96d8c478acb7d8a2d97cc86e23515a7968cdf0e298307ca200b6d8512a0f5d8"),
  identity("2026.11.15.5", "763ce9f86132cd5051819f3a4fe35cfd296ec2551f68000818a85ad980f22c58"),
  identity("2026.11.15.6", "3063e0f8e3f0fbd3d256d9b6ae635bf02d129c049c99849ae376e03082896973"),
  identity("2026.11.15.7", "28ae48475970fd17617292ae3a3b9823769ed3c9c8fc9d9a6774d32199a510ff"),
  identity("2026.11.15.8", "697c6313094ef71186f966402e32524d8ae9f49c0f1b86d4d9d918dac8e0d499"),
  identity("2026.11.17.1", "992ed8cd0bbfda5a5d2774394000339c0a7245f1ce15775c74f6d9424238493e"),
  identity("2026.11.17.2", "9010b4c2b0abf9863fc70b3e8482fc500ecb4cfa8ced51f3776006e2066ebb02"),
  identity("2026.11.17.3", "1346e7abf511d196a889b87231c098b7c6c9694690177db57a28ae2e8c368485"),
  identity("2026.11.17.4", "001acfd88189bb756f0fee77209ade989f990d1eaae7b5bc992604cea514cbdf"),
  identity("2026.11.17.5", "8c726d7c0c3959256bc42c935cedf9f6223e56941afb5caca16e1a8a2a13259c"),
  identity("2026.11.17.6", "32f390c60478608464840c4471a10de28ddb8538cad795c63604df97b47c00f7"),
  identity("2026.11.17.7", "2a7bcbfa2c1f5ee25763ee24c9da67d2adb9b7d7d8f6e8ed67fb4af631a1bda8"),
  identity("2026.11.17.8", "35e68e27defa35a87bc1534c2ac8892bf1bbcdb4247486bc6bd098ee71261790"),
  identity("2026.11.17.9", "1b4ba16a649580df24e25cd4c8c24e999756286a29bd117e24c0addc4f099d8f"),
  identity("2026.11.18.1", "18a96a99165a0266ac83b5807ce14b83aa04b4b6701b19de8314559196dca132"),
  identity("2026.11.18.2", "fa76708ee68f6e0626eb98dd1909fae215d4fb2e76373df0427287e35cbeabc8"),
  identity("2026.11.18.3", "87177637f262036044be9d3c72fbbe339b80d19061a45d06d766b2531a701a75"),
  identity("2026.11.18.5", "7728d82d75d26e95ab4b9ed61ae5f267bed89825618d252b6699701f0819de6c"),
  identity("2026.11.19.1", "c8e4bbf72a7e39b1d8c5ddd4f42ee9390fded2925e6c7c1ebb9f61ecde00ba03"),
  identity("2026.11.20.1", "4f88c13c76732bc5779afda1d8199e012200fcd653567f7f700f8c3611e8e21a"),
  identity("2026.11.20.2", "8ca2ea94e1f70fa13a10da570b087528818386e23486a9b2692780f899f3d007"),
  identity("2026.11.20.3", "83c49cb13db2d3356cb37d802349ed745df64a01a86795945ace8dbc50d61f3c"),
  identity("2026.11.20.4", "06d38a6e4baedfe8ae7ce029f39c6cdaf30fa842c186d6f430d06db5a08f3d4a"),
  identity("2026.11.20.5", "4a567238a31067773d0e74d3184c97b983044c330a4b075f7c484bfd06b7100f"),
  identity("2026.11.22.1", "d7f6f75bc3c79435c4b4c72158cd57b9cafcd1e5809f0f1d858f01d12d262f4d"),
  identity("2026.11.22.2", "75e7434c68839e0bc362d8cf5f52408dfc0c31301c5f8389e96656bac1cda39d"),
  identity("2026.11.22.3", "9263f24c362351b874a52bb727700e6361495da4b75ad7a467aecd6c1c96f2d7"),
  identity("2026.11.23.1", "f61c0c827e6c4b628c10b13fa904935a8e419fe1e5909aa1326bcb0fd7611821"),
  identity("2026.11.27.4", "56def4d17b574b992598d498b46a586e2c23dd5594281f23c7bb661ec3fa21a0"),
  identity("2026.11.27.5", "40de40a1e33ba311586714bb715937eb6a2f6c6c2388ccdf5e4e31d359d2263c"),
  identity("2026.11.30.1", "050f78ad14e0cc968df7f1d2b57dc0e8a593e3e8659c014436e7622f55a63ac0"),
  identity("2026.11.29.3", "63cfa6ad17a8986571c256585bd78f0ea3419247178e4f14938b94bf0b227bc6"),
  identity("2026.11.29.2", "03e5dafec33febccf7578fab0026918f8ddd6e72d901cb31711a141df3da2f5b"),
  identity("2026.11.29.1", "e04615247144a53c11d22c2eca484ed69fbe5b8c636d59f527c8c8660d205879"),
  identity("2026.11.28.3", "fb582b188711110cf9f4c966574550297dc59fccc191619bebe2dde2f305eba2"),
  identity("2026.11.28.2", "dd1edf73e6bb8d5344ac8ef8e385e8cdbdb0efccdd32760ae99a9cdf502e0b27"),
  identity("2026.11.28.1", "0b8a869f7690b010cf92033f8947ee625f311883677f9e8a63690e4733511b50"),
  identity("2026.11.27.7", "0a3685f32aee9af2852c79b13f00eb5f5e7e983dbd105d94b038e905e3f8173d"),
  identity("2026.11.27.6", "986a7c12edf98a7b4d01e73007c3753345bcd33480bd7674ec8449bfbb17486a"),
  identity("2026.11.27.3", "db5527a2e26b32897a5c7719acb3f428eb2619ea472820a7c9169f064c49c87d"),
  identity("2026.11.27.2", "3f361fe908aa51fa02a6e9de07ffdc881acc25bd60a9f001559915d4f4b48ee3"),
  identity("2026.11.27.1", "db5ca976e20d73ba2f310023a68d1e56d6abf8a249feff36900ebc7b574ea591"),
  identity("2026.11.26.1", "85070186634722fcf9e346a1ae6630cc30b6fb8809fe3458a47f51055c282a17"),
  identity("2026.11.25.2", "666c410c373d21a1f36cf96c2776cb8e31495703cb96f8e1bd5446bc4d566587"),
  identity("2026.11.25.1", "e31772cddbca5f2c0480ced6247792366e0ec4ba438dd2735979dabf75fc379a"),
  identity("2026.11.21.1", "0ca520a62c0f85664cbb1577c3125eef6371f03e9715eab714fc4118f6c018bf"),
  identity("2026.11.18.4", "4eff220ba9a6b103e0a7892204aeccced297674749d0a269916f71736810b6d3"),
  identity("2026.11.11.2", "21d6f9aaed7820ef3c80c5fecc2c237ebe9fdc63bcd7b819dae0b341de81a15f"),
  identity("2026.11.10.5", "152d4137a9f509b4461dd444c43dff214dab3cdf6fc2c6affcf699c77588f993"),
  identity("2026.10.20.2", "e89fbe1b10c5ed4c365a0d300b79c4b8f836a6c4811e7eb8b579defb0cd67f42"),
  identity("2026.09.24.3", "bd19950142f7c8e76f615b2ed1de075f76372a3b49bedd5291fa2242c540ce73"),
  identity("2026.09.24.2", "54898f145b981d4933bb32f09cdfa06e2e75a5c4916fe9a204f86fce6d8d5624"),
  identity("2026.09.24.1", "23214684196ddc161e76df3b49501c2239c4843e751497b332d81088802e5e04"),
  identity("2026.09.22.2", "1569888d0f18186e8291c9752a3b2823028afb044c8596e129924ce05dfc147a"),
  identity("2026.09.22.1", "bff286ca0eb95e56f27ff1c8f5ee26e0f759032f892d46a1106c57296e4e4850"),
  identity("2026.09.21.1", "ff60ff578397dbb49f3405762b4733adc0187b9912e8340671678351295a1469"),
  identity("2026.09.15.2", "17f367fbffbda1212fd61e4aab5e45f0646528de388b0667d0e4dc33c011711f"),
  identity("2026.09.15.1", "8c78992766b7f6f5aa499556342e3ff4e340bd5f8718850b488b4ce09e8dcf49"),
  identity("2026.09.08.3", "9f7d173d1912dc3001770ecbb5fc31b601660b331591b0526311f666057318f9"),
  identity("2026.09.08.2", "1660674e4927585463122666f3471de1ce7e6bc391f476c83f2fb96548f9672e"),
  identity("2026.09.07.1", "73ba80eb4007cdba90046637af0efc4712b395532a3fe890cc6a2bbb6dc322cb"),
  identity("2026.09.06.4", "a832ddf64c1d7f35bf80f2886d00579580befd03d8c025e9f638cc5fff1761db"),
  identity("2026.09.06.3", "5ea99797e6a1f7b105d1af07c191585c386df5590bd65a3389f045a41466dbef"),
  identity("2026.09.06.2", "9ace71d709cb9aabd27f188c3a6f6ca98fe906d619f156a1b47928fa22c54aee"),
  identity("2026.09.06.1", "61ab17bececd79e77464acc2653bb549d811628544a36942302b597473d2900c"),
  identity("2026.09.05.10", "c48b6f0df47743e4fd4978b3a886e1fb68ee5cc163d51781cd8c7a4a539b7860"),
  identity("2026.09.05.9", "89b5e64591d3cff0f2a4f28460ee9075221946ed37694ec5eb566c5a40af4127"),
  identity("2026.09.05.8", "007b9fcf9b667da3264875682d0d72feabff5729b4d7adcc168f6a2dbbcdc545"),
  identity("2026.09.05.7", "d3631ea66b7d74084e1f29e7795f2459e6e215c4f97a6e231ccf480f3cb9ba9b"),
  identity("2026.09.05.6", "1226dfc97e54f745b84b934e89246adc4453f85b3bdad1e14fc892d9ff5d1da4")]);
export type ProviderDesktopWorkerIdentity = z.infer<typeof Identity>;
export function parseProviderDesktopWorkerIdentity(input: unknown): ProviderDesktopWorkerIdentity {
  try { return Identity.parse(input); }
  catch { throw new Error("Invalid provider desktop worker identity"); }
}

const Cleanup = z.union([
  z.object({ state: z.literal("pending") }).strict(),
  z.object({ state: z.enum(["not_started", "verified_stopped"]), bootId: Uuid }).strict(),
]);
const Receipt = z.object({ version: z.literal(3), identity: Identity,
  state: z.enum(["unknown", "running", "stopping", "cancelled", "failed", "succeeded"]), stopped: z.boolean(), desktopCleanup: Cleanup,
}).strict().refine(value => value.stopped === ["cancelled", "failed", "succeeded"].includes(value.state)
  && (value.desktopCleanup.state === "pending" || value.stopped)
  && (value.desktopCleanup.state !== "not_started" || value.state === "cancelled"));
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
    const checkedClock = parseProviderGuestClock(`HIVRA_GUEST_CLOCK_V1 ${JSON.stringify(clock)}\n`);
    let launch: ProviderDesktopLaunch | undefined;
    if (input.action === "start") {
      if (input.authority.computerId !== input.agentId) throw new Error();
      launch = parseProviderDesktopLaunch(input.launch, input.authority);
    }
    const identity = (input.action === "start" ? CurrentIdentity : Identity).parse(input.action === "start"
      ? { version: 3, agentId: input.agentId, operationId: input.operationId,
        bundle: providerGuestBundleReceipt(input.scope, input.assets), desktopCleanup: { profile: PROFILE, closureSha256 } }
      : input.identity);
    const maxRunMs = [VERSION, "2026.12.01.1", "2026.11.30.1", "2026.11.29.3", "2026.11.29.2", "2026.11.29.1", "2026.11.28.3", "2026.11.28.2", "2026.11.28.1", "2026.11.27.7", "2026.11.27.6", "2026.11.27.5", "2026.11.27.4", "2026.11.27.3", "2026.11.27.2", "2026.11.27.1", "2026.11.26.1", "2026.11.25.2", "2026.11.25.1", "2026.11.23.1", "2026.11.22.3", "2026.11.22.2", "2026.11.22.1", "2026.11.11.4", "2026.11.11.3", "2026.11.11.2", "2026.11.11.1", "2026.11.10.5", "2026.11.10.4", "2026.11.10.3", "2026.11.10.2", "2026.11.10.1", "2026.11.03.1", "2026.10.20.2", "2026.10.20.1", "2026.10.07.1", "2026.09.24.4", "2026.09.24.3", "2026.09.24.2", "2026.09.24.1", "2026.09.22.2", "2026.09.22.1", "2026.09.21.1", "2026.09.15.2", "2026.09.06.3", "2026.09.06.2", "2026.09.06.1", "2026.09.05.10", "2026.09.05.9", "2026.09.05.8"].includes(identity.bundle.provisionerVersion) ? 1_200_000 : 480_000;
    if (checkedClock.boottimeMs > Number.MAX_SAFE_INTEGER - maxRunMs) throw new Error();
    if (identity.agentId !== input.agentId || identity.operationId !== input.operationId
      || identity.bundle.scopeSha256 !== providerGuestBundleScopeSha256(input.scope)) throw new Error();
    const request = input.action === "start"
      ? { action: input.action, identity, clock: checkedClock, manifest: providerGuestBundleManifest(input.scope, input.assets), launch }
      : { action: input.action, identity, clock: checkedClock };
    const raw = JSON.stringify(request);
    if (Buffer.byteLength(raw) > 128 * 1024) throw new Error();
    const recipe = providerGuestWorkerRecipe(identity.bundle.provisionerVersion);
    const boundRelease = identity.bundle.provisionerVersion === VERSION ? release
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
      : identity.bundle.provisionerVersion === "2026.11.23.1" ? appSubpathGatewayRelease
      : identity.bundle.provisionerVersion === "2026.11.22.3" ? staleFailedUnitsRelease
      : identity.bundle.provisionerVersion === "2026.11.22.2" ? agentZeroSyncRelease
      : identity.bundle.provisionerVersion === "2026.11.22.1" ? desktopConnectionRelease
      : identity.bundle.provisionerVersion === "2026.11.21.1" ? directSigninRelease
      : identity.bundle.provisionerVersion === "2026.11.20.5" ? catalogStackRuntimeRelease
      : identity.bundle.provisionerVersion === "2026.11.20.4" ? catalogStackRelease
      : identity.bundle.provisionerVersion === "2026.11.20.3" ? universalCatalogHardenedRelease
      : identity.bundle.provisionerVersion === "2026.11.20.2" ? universalCatalogRelease
      : identity.bundle.provisionerVersion === "2026.11.20.1" ? cliTransportRelease
      : identity.bundle.provisionerVersion === "2026.11.19.1" ? xpraBrowserRelease
      : identity.bundle.provisionerVersion === "2026.11.18.5" ? cliConnectorRelease
      : identity.bundle.provisionerVersion === "2026.11.18.4" ? noBootUpgradeRelease
      : identity.bundle.provisionerVersion === "2026.11.18.3" ? snapFreeBootRelease
      : identity.bundle.provisionerVersion === "2026.11.18.2" ? emptyModeRelease
      : identity.bundle.provisionerVersion === "2026.11.18.1" ? veniceChatRelease
      : identity.bundle.provisionerVersion === "2026.11.17.9" ? installReasonRelease
      : identity.bundle.provisionerVersion === "2026.11.17.8" ? readinessRelease
      : identity.bundle.provisionerVersion === "2026.11.17.7" ? basePathRelease
      : identity.bundle.provisionerVersion === "2026.11.17.6" ? presetRelease
      : identity.bundle.provisionerVersion === "2026.11.17.5" ? tgApplyRelease
      : identity.bundle.provisionerVersion === "2026.11.17.4" ? launchFixesRelease
      : identity.bundle.provisionerVersion === "2026.11.17.3" ? agentZeroUsrEnvRelease
      : identity.bundle.provisionerVersion === "2026.11.17.2" ? agentZeroSettingsRelease
      : identity.bundle.provisionerVersion === "2026.11.17.1" ? latestAgentsRelease
      : identity.bundle.provisionerVersion === "2026.11.15.8" ? productionAgentZeroHotfixRelease
      : identity.bundle.provisionerVersion === "2026.11.15.7" ? usrPluginsRelease
      : identity.bundle.provisionerVersion === "2026.11.15.6" ? watchdogRelease
      : identity.bundle.provisionerVersion === "2026.11.15.5" ? lockFdRelease
      : identity.bundle.provisionerVersion === "2026.11.15.3" ? resilienceRelease
      : identity.bundle.provisionerVersion === "2026.11.15.2" ? stateImportRelease
      : identity.bundle.provisionerVersion === "2026.11.15.1" ? a0EntryFallbackRelease
      : identity.bundle.provisionerVersion === "2026.11.14.1" ? connectLinksRelease
      : identity.bundle.provisionerVersion === "2026.11.13.6" ? connectGrantsRelease
      : identity.bundle.provisionerVersion === "2026.11.13.5" ? discordDoorbellRelease
      : identity.bundle.provisionerVersion === "2026.11.13.4" ? doorbellRelease
      : identity.bundle.provisionerVersion === "2026.11.13.3" ? hostCredentialRelease
      : identity.bundle.provisionerVersion === "2026.11.13.2" ? hostIngressStartRelease
      : identity.bundle.provisionerVersion === "2026.11.13.1" ? wakeProxyRelease
      : identity.bundle.provisionerVersion === "2026.11.12.5" ? nuphosRelease
      : identity.bundle.provisionerVersion === "2026.11.12.4" ? openbotRelease
      : identity.bundle.provisionerVersion === "2026.11.12.3" ? restorePointsRelease
      : identity.bundle.provisionerVersion === "2026.11.12.2" ? gitGuardRelease
      : identity.bundle.provisionerVersion === "2026.11.12.1" ? hermesModelRelease
      : identity.bundle.provisionerVersion === "2026.11.11.7" ? webappRelease
      : identity.bundle.provisionerVersion === "2026.11.11.6" ? libatomicRelease
      : identity.bundle.provisionerVersion === "2026.11.11.5" ? gatewayRelease
      : identity.bundle.provisionerVersion === "2026.11.11.4" ? hermesRelease
      : identity.bundle.provisionerVersion === "2026.11.11.3" ? chatEffortRelease
      : identity.bundle.provisionerVersion === "2026.11.11.2" ? chromePinRelease
      : identity.bundle.provisionerVersion === "2026.11.11.1" ? browserViewRelease
      : identity.bundle.provisionerVersion === "2026.11.10.5" ? deepseekModelRelease
      : identity.bundle.provisionerVersion === "2026.11.10.4" ? linuxServerRelease
      : identity.bundle.provisionerVersion === "2026.11.10.3" ? freshnessRelease
      : identity.bundle.provisionerVersion === "2026.11.10.2" ? creditsRelease
      : identity.bundle.provisionerVersion === "2026.11.10.1" ? hardeningRelease
      : identity.bundle.provisionerVersion === "2026.11.03.1" ? clipboardRelease
      : identity.bundle.provisionerVersion === "2026.10.20.2" ? appUpdateRelease
      : identity.bundle.provisionerVersion === "2026.10.20.1" ? ownedUpdateRelease
      : identity.bundle.provisionerVersion === "2026.10.07.1" ? claudeAppRelease
      : identity.bundle.provisionerVersion === "2026.09.24.4" ? terminalFollowupsRelease
      : identity.bundle.provisionerVersion === "2026.09.24.3" ? terminalSocketsRelease
      : identity.bundle.provisionerVersion === "2026.09.24.2" ? persistentSessionsRelease
      : identity.bundle.provisionerVersion === "2026.09.24.1" ? detachedRunsRelease
      : identity.bundle.provisionerVersion === "2026.09.22.2" ? desktopPlannerRelease
      : identity.bundle.provisionerVersion === "2026.09.22.1" ? activityTracingRelease
      : identity.bundle.provisionerVersion === "2026.09.21.1" ? omarchyCursorRelease
      : identity.bundle.provisionerVersion === "2026.09.15.2" ? priorCapacityRelease
      : identity.bundle.provisionerVersion === "2026.09.15.1" ? priorFifteenRelease
      : identity.bundle.provisionerVersion === "2026.09.08.3" ? previousRelease
      : identity.bundle.provisionerVersion === "2026.09.07.1" ? densityRelease
      : identity.bundle.provisionerVersion === "2026.09.06.4" ? scalingRelease
      : identity.bundle.provisionerVersion === "2026.09.06.3" ? transferRelease
      : identity.bundle.provisionerVersion === "2026.09.06.2" ? preparedRelease
      : identity.bundle.provisionerVersion === "2026.09.06.1" ? editorRelease
      : identity.bundle.provisionerVersion === "2026.09.05.10" ? ownershipRelease
      : identity.bundle.provisionerVersion === "2026.09.05.9" ? workspaceRelease
      : identity.bundle.provisionerVersion === "2026.09.05.8" ? coldStartRelease
      : identity.bundle.provisionerVersion === "2026.09.05.7" ? framingRelease : priorRelease;
    const worker = boundRelease.files.find(file => file.path === "hivra-provider-worker.py");
    if (!worker || recipe.workerSha256 !== worker.sha256 || recipe.workerSize !== worker.bytes) throw new Error();
    // Retained recovery takes precedence and never even reads the current
    // bundle. Only the pre-dispatch absence case may use the SAME pinned worker
    // from current. A missing/changed retained controller after dispatch cannot
    // be repaired or hidden by a fallback, download, overwrite or new release.
    const script = `import base64, hashlib, io, os, stat, sys
try:
    def directory(path):
        info = os.lstat(path)
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise ValueError()
    def exists(path):
        try:
            os.lstat(path)
            return True
        except FileNotFoundError:
            return False
    path = "/opt/hivra/provider-bundle/current/hivra-provider-worker.py"
    retained = False
    ${input.action === "start" ? "# Starts use the exact current bundle; the worker retains it before dispatch." : `for parent in ["/", "/var", "/var/lib"]:
        directory(parent)
    root = "/var/lib/hivra/provider-install"
    if exists("/var/lib/hivra"):
        directory("/var/lib/hivra")
        if exists(root):
            directory(root)
            if exists(root + "/controller.py"):
                path = root + "/controller.py"
                retained = True
            elif exists(root + "/dispatch.json") or exists(root + "/started.json"):
                raise ValueError()`}
    if not retained:
        for parent in ["/", "/opt", "/opt/hivra", "/opt/hivra/provider-bundle", "/opt/hivra/provider-bundle/current"]:
            directory(parent)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size != ${recipe.workerSize}:
            raise ValueError()
        with os.fdopen(fd, "rb", closefd=False) as stream:
            source = stream.read(${recipe.workerSize + 1})
    finally:
        os.close(fd)
    if hashlib.sha256(source).hexdigest() != "${recipe.workerSha256}":
        raise ValueError()
    module = {"__name__": "hivra_provider_worker", "__file__": path}
    exec(compile(source, path, "exec"), module)
    sys.argv = [path]
    sys.stdin = io.TextIOWrapper(io.BytesIO(base64.b64decode("${Buffer.from(raw).toString("base64")}", validate=True)), encoding="utf-8")
    sys.exit(module["main"]())
except Exception:
    print("Provider desktop installer operation could not be verified", file=sys.stderr)
    sys.exit(1)
`;
    return { identity, script };
  } catch { throw new Error("Invalid provider desktop worker request"); }
}

/** Cleanup authority is distinct from installer outcome and must match the
 * guest boot sampled on this invocation. Persisting this receipt alone is not
 * a timeless readiness/delete grant or proof of whole-computer teardown.
 */
export function parseProviderDesktopWorkerReceipt(output: string, expected: ProviderDesktopWorkerIdentity, clock: ProviderGuestClock): ProviderDesktopWorkerReceipt {
  try {
    const marker = "HIVRA_PROVIDER_WORKER_V1 "; // Existing wire marker; envelope discriminates v3.
    const checkedClock = parseProviderGuestClock(`HIVRA_GUEST_CLOCK_V1 ${JSON.stringify(clock)}\n`);
    if (Buffer.byteLength(output) > 4096 || !output.startsWith(marker) || !output.endsWith("\n")
      || output.indexOf("\n") !== output.length - 1 || output.includes("\r")) throw new Error();
    const receipt = Receipt.parse(JSON.parse(output.slice(marker.length)));
    if (JSON.stringify(receipt.identity) !== JSON.stringify(Identity.parse(expected))
      || (receipt.desktopCleanup.state !== "pending" && receipt.desktopCleanup.bootId !== checkedClock.bootId)) throw new Error();
    return receipt;
  } catch { throw new Error("Invalid provider desktop worker receipt"); }
}
