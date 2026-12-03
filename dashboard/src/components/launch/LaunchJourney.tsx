"use client";

import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import Link from "@/components/ui/NavigationLink";
import { useRouter, useSearchParams } from "next/navigation";
import { useAuth } from "@clerk/nextjs";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Check,
  Cloud,
  Droplet,
  Server,
} from "lucide-react";
import { ThinkingOrb } from "@/components/ui/ThinkingOrb";
import { useHitstopPress, useImpactFrame } from "@/components/ui/tactile";

import {
  DeploymentDestinationControl,
  DestinationOption,
  measuredTargetCapacity,
  useLaunchDestination,
  type LaunchDestinationChoice,
  type LaunchDestinationState,
} from "@/components/dashboard/welcome/DeploymentDestinationControl";
import { parseLaunchTargetHandoff } from "@/components/dashboard/welcome/launch-target-handoff";
import { useHermesWorkspaceReadiness } from "@/components/dashboard/welcome/useHermesWorkspaceReady";
import { useAgentRunningReadiness } from "@/components/dashboard/welcome/useAgentRunningReadiness";
import { useTokenGeoAccess } from "@/hooks/useTokenGeoAccess";
import { useInterval, useOncePerKey } from "@/hooks/primitives";
import { ManagedVeniceDepositModal } from "@/components/billing/ManagedVeniceDepositModal";
import type { DeploymentTargetDto, DigitalOceanDeploymentTargetDto } from "@/lib/infrastructure/contracts";
import { formatDigitalOceanBalance, listManagedSessions } from "@/lib/hivra/managed-session-client";
import { useDigitalOceanBalance } from "@/components/infrastructure/useDigitalOceanBalance";
import {
  digitalOceanHarnessFor,
  digitalOceanLaunchVaultKeyId,
  digitalOceanModelProblem,
  digitalOceanModelSummary,
  digitalOceanSizeFor,
  digitalOceanSizeLabel,
  digitalOceanTargetRuns,
} from "@/lib/launch/digitalocean-launch";
import { DigitalOceanLaunchPlan, digitalOceanBalanceProblem } from "./DigitalOceanLaunchPlan";
import { LaunchCapacitySheet } from "./LaunchCapacitySheet";
import { AttachEntryLink } from "./AttachEntryLink";
import { fetchCatalogOrder } from "./catalog-claims-client";
import { LaunchCatalogPage, LaunchCatalogToolbar } from "./LaunchCatalog";
import { GitHubDeployPanel } from "./GitHubDeployPanel";
import { CLAUDE_SANDBOX_TILE, COMPUTER_TILES, offeredAgentTiles, type ChooseTile } from "./launch-tiles";
import catalogStyles from "./LaunchCatalog.module.css";
import { agentLaunchWatchRow } from "@/lib/agent-computers/agent-surfaces";
import { targetSupportsLaunchModelSettings } from "@/lib/hivra/agent-placement";
import { providerComputerResourceFloor } from "@/lib/hivra/provider-computer-resource-floor";
import {
  fetchPlanStrict,
  HivraLaunchCorrectableError,
  HivraLaunchRejectedError,
  listAgentsResult,
  type PlanInfo,
} from "@/lib/hivra/agent-api";
import { requestManagedVeniceSummary } from "@/lib/billing/managed-venice-client";
import { buildInfrastructureSetupHref, isPortableAgentLaunchId, parsePortableLaunchResourceId } from "@/lib/hivra/launch-navigation";
import { FIRST_RUN_AGENTS, type FirstRunAgent } from "@/lib/hivra/first-run-agents";
import { getCatalogAppManifest, isCatalogAppLaunchable } from "@/lib/hivra/catalog-manifests";
import {
  describeGitHubRuntimeImages,
  isGithubDeployEnabled,
  parseGitHubRepoUrl,
} from "@/lib/hivra/github-deploy";
import { isLocalAuthMode } from "@/lib/self-host/config";
import {
  HERMES_NAME_MAX_LENGTH,
  isLaunchProfileId,
  LAUNCH_NAME_MAX_LENGTH,
  PROFILE_DETAILS,
  profileHasBrowser,
  runsOnHivraCloudOnly,
  type LaunchCapacityChoice,
  type LaunchDraft,
  type LaunchGitHubDeployDraft,
  type LaunchModelAccess,
  type LaunchProfileId,
  type LaunchResourceKind,
  type LaunchStage,
} from "@/lib/launch/contracts";
import { HERMES_LAUNCH_PROFILE, withHermesLane } from "@/lib/hermes-computer/launch-lane";
import { isSharedMemoryCompatibleType } from "@/lib/agent-network/brain-compatibility";
import {
  clearLaunchDraft,
  createLaunchDraft,
  isUnfinishedLaunchDraft,
  readLaunchDraft,
  writeLaunchDraft,
} from "@/lib/launch/draft-store";
import {
  LaunchCorrectableError,
  launchResultHref,
  launchResumeModeFor,
  opensOnAcceptanceFor,
  holdsForReadiness,
  reconcileLaunchDraft,
  savedMemoryKey,
  submitLaunchDraft,
  type LaunchObservation,
} from "@/lib/launch/launch-adapter";
import {
  apiKeyProviders,
  freshModelAccess,
  hasModelAccess,
  modelAccessOptions,
  modelAccessProblem,
  modelCostNote,
  recommendedModelAccessMode,
  savedKeyHint,
  withModelAccessDefault,
  type CreditsBalance,
  type SavedModelKey,
} from "@/lib/launch/model-access";
import {
  capabilitySummary,
  cheapestPlanForSize,
  costSummary,
  defaultLaunchName,
  destinationSizeLimits,
  fitSizePresets,
  fittingPresetFor,
  formatLaunchSize,
  isolationDetail,
  isPaidPlan,
  launchFit,
  launchNameProblem,
  launchProfileFitSubject,
  launchReturnPath,
  launchSubstrate,
  matchingSizePreset,
  ownCapacityLabel,
  ownServerHolds,
  parseLaunchArrival,
  planHoldAction,
  planHoldMessage,
  recommendedLaunchSize,
  sameLaunchSize,
  sizeLabel,
  sizePresets,
  sizeWithinLimits,
  unfinishedLaunchNotes,
  upgradeObserved,
  upgradeRequestSize,
  type LaunchArrival,
  type LaunchFit,
  type LaunchFitEvidence,
  type PlanHold,
  type SizeLimits,
  type SizePreset,
} from "@/lib/launch/launch-plan";
import { launchResourcePolicy } from "@/lib/launch/resource-envelope";
import {
  catalogJobCounts,
  filterCatalog,
  isCatalogFiltered,
  isLaunchCatalogEnabled,
  NO_CATALOG_FILTER,
  orderCatalogByUse,
  relatedCatalogItems,
  type CatalogFilter,
} from "@/lib/launch/launch-catalog";
import {
  captureLaunchEvent,
  captureLaunchEventOnce,
  launchErrorMessage,
  launchEventContext,
  launchFailureStage,
  type LaunchFunnelEvent,
} from "@/lib/launch/launch-telemetry";
import {
  loadLaunchTemplate,
  safeTemplateRef,
  type LaunchTemplate,
  type LaunchTemplateLookup,
} from "@/lib/launch/launch-template";
import {
  loadLiteLaunchHandoff,
  profileCarriesLiteContext,
  safeLiteAgentRef,
  type LiteHandoffLookup,
} from "@/lib/launch/lite-handoff";
import { PLANS } from "@/lib/subscription/plans";

import styles from "./LaunchJourney.module.css";
import { attributionFromParams, captureVeniceAttribution } from "@/lib/venice/attribution";
import { parseAgentParam, parseVeniceInference, withVeniceInference } from "@/lib/venice/launch-link";

/** The cheapest paid plan's monthly price, as the Free notice names it. */
const firstPaidPrice = "$" + (PLANS.operator.price / 100).toFixed(2);
import { ModelAccessControl } from "./ModelAccessControl";

async function prepareVenicePromoForLaunch(): Promise<void> {
  try {
    await fetch("/api/billing/venice-promo?prepareLaunch=1", { cache: "no-store" });
  } catch {
    // The promo is optional: Launch reads the balance either way.
  }
}

function planCanFit(plan: PlanInfo | null, resources: LaunchDraft["resources"], poolExempt = false): boolean {
  if (!plan?.usage) return false;
  // A Free account holds no Hivra Cloud computer: hosted compute is bought.
  if (!isPaidPlan(plan)) return false;
  return plan.maxCpuPerAgent >= (resources.maximumCpu ?? resources.cpu)
    && plan.maxRamPerAgent >= (resources.maximumRam ?? resources.ram)
    // A pool-exempt agent (Aeon) uses an agent slot, not the CPU and memory pool.
    && (poolExempt || (plan.poolCpu - plan.usage.usedCpu >= resources.cpu
      && plan.poolRam - plan.usage.usedRam >= resources.ram));
}

function isPoolExempt(profileId: LaunchProfileId | null): boolean {
  return profileId !== null && launchProfileFitSubject(profileId).poolExempt;
}

/** What the plan lets one launch use, or null until its usage is known. */
function planSizeLimits(plan: PlanInfo | null): SizeLimits | null {
  return plan?.usage ? destinationSizeLimits("hivra-managed", null, plan) : null;
}

/** Hivra's size for a profile on Hivra Cloud: the recommendation, with its
 * maximum brought down to the plan's per-agent cap when it is over it. */
function recommendedForPlan(profileId: LaunchProfileId, plan: PlanInfo | null, browser: boolean) {
  return recommendedLaunchSize(profileId, planSizeLimits(plan), { browser });
}

/** Hivra's size for a profile at the chosen destination. Profiles with a
 * browser also follow their browser choice; withBrowserDefault owns that. */
function recommendedHere(
  profileId: LaunchProfileId,
  mode: LaunchDestinationState["mode"],
  selectedTarget: DeploymentTargetDto | null,
  plan: PlanInfo | null,
) {
  if (mode === "hivra-managed") return recommendedForPlan(profileId, plan, false);
  return recommendedLaunchSize(profileId, destinationSizeLimits(mode, selectedTarget, plan), { browser: false });
}

/** The draft with Hivra's own size fitted to where it runs. A pure function
 * of the draft and its destination, like the browser default: a size Hivra
 * picked follows the plan and the host (so a draft restored after an upgrade
 * gets the new plan's size), and a size the owner chose never moves. */
function withRecommendedSize(
  current: LaunchDraft,
  context: Omit<BrowserDefaultContext, "browserDefault"> & { loading: boolean },
): LaunchDraft {
  if (!current.profileId || profileHasBrowser(current.profileId)) return current;
  if (current.resources.source !== "recommended" || current.submittedDeployment || current.stage === "launch") return current;
  // A host list that is still loading reports no host; keep the size until
  // the evidence is back instead of flickering through the recommendation.
  if (current.launchRequestId !== context.restoredFor || context.loading) return current;
  const resources = recommendedHere(current.profileId, context.mode, context.selectedTarget, context.plan);
  return sameLaunchSize(resources, current.resources) ? current : { ...current, resources };
}

function browserFloorFor(profileId: LaunchProfileId) {
  return launchResourcePolicy(profileId, { browser: true }).floor;
}

function baseFloorFor(profileId: LaunchProfileId) {
  return launchResourcePolicy(profileId, { browser: false }).floor;
}

/** Mirrors the welcome forms' default: a browser starts on only when a paid
 * plan can hold its floor. Hivra Cloud refuses browser automation on Free. */
function planFitsBrowser(profileId: LaunchProfileId, plan: PlanInfo | null): boolean {
  const floor = browserFloorFor(profileId);
  return isPaidPlan(plan)
    && planCanFit(plan, { ...floor, maximumCpu: floor.cpu, maximumRam: floor.ram, source: "recommended" });
}

function sameResources(a: LaunchDraft["resources"], b: LaunchDraft["resources"]): boolean {
  return a.source === b.source
    && a.cpu === b.cpu
    && a.ram === b.ram
    && (a.maximumCpu ?? a.cpu) === (b.maximumCpu ?? b.cpu)
    && (a.maximumRam ?? a.ram) === (b.maximumRam ?? b.ram);
}

function meetsFloor(profileId: LaunchProfileId, resources: LaunchDraft["resources"], browser: boolean): boolean {
  const floor = browser ? browserFloorFor(profileId) : baseFloorFor(profileId);
  return resources.cpu >= floor.cpu && resources.ram >= floor.ram;
}

function isWholeProviderComputer(target: DeploymentTargetDto | null): boolean {
  return target !== null && (target.capabilities as unknown as { kind?: string }).kind === "provider-vm";
}

/** A profile's browser default for the chosen destination. A browser that
 * follows the destination starts on for Hivra Cloud when the plan holds it,
 * and on the owner's own capacity when the selected host's measured capacity
 * holds its floor, as the welcome forms did. OpenClaw's starts off. Null while
 * the plan or the selected host is not known yet. */
function recommendedBrowser(
  profileId: LaunchProfileId,
  mode: LaunchDestinationState["mode"],
  selectedTarget: DeploymentTargetDto | null,
  plan: PlanInfo | null,
): boolean | null {
  const browser = PROFILE_DETAILS[profileId].browser;
  if (browser === "none" || browser === "opt-in") return false;
  if (mode === "hivra-managed") return plan ? planFitsBrowser(profileId, plan) : null;
  if (!selectedTarget) return null;
  const capacity = measuredTargetCapacity(selectedTarget);
  const floor = browserFloorFor(profileId);
  return capacity.cpu >= floor.cpu && capacity.ramGb >= floor.ram;
}

/** Whether the chosen destination can hold this size. Unknown capacity counts
 * as holding it, so missing evidence never forces a smaller size. */
function destinationHolds(
  mode: LaunchDestinationState["mode"],
  selectedTarget: DeploymentTargetDto | null,
  plan: PlanInfo | null,
  resources: LaunchDraft["resources"],
  poolExempt = false,
): boolean {
  if (mode === "hivra-managed") return !plan?.usage || planCanFit(plan, resources, poolExempt);
  // A provider computer is used whole; the requested size is not a slice of it.
  if (!selectedTarget || isWholeProviderComputer(selectedTarget)) return true;
  const capacity = measuredTargetCapacity(selectedTarget);
  return capacity.cpu >= resources.cpu && capacity.ramGb >= resources.ram;
}

/** Resources for a browser choice. Turning the browser off never shrinks a
 * size that meets the base floor and still fits, and turning it on raises
 * only what is below the browser floor. A recommended size the destination can
 * no longer hold falls back to the recommendation for that choice. */
function resourcesForBrowser(
  profileId: LaunchProfileId,
  resources: LaunchDraft["resources"],
  browser: boolean,
  plan: PlanInfo | null,
  holds: (resources: LaunchDraft["resources"]) => boolean,
): LaunchDraft["resources"] {
  const floor = browser ? browserFloorFor(profileId) : baseFloorFor(profileId);
  const fits = meetsFloor(profileId, resources, browser);
  const pinned = PROFILE_DETAILS[profileId].sizing === "pinned";
  if (resources.source === "custom") {
    if (fits) return resources;
    const cpu = Math.max(resources.cpu, floor.cpu);
    const ram = Math.max(resources.ram, floor.ram);
    return {
      ...resources,
      cpu,
      ram,
      maximumCpu: pinned ? cpu : Math.max(resources.maximumCpu ?? cpu, cpu),
      maximumRam: pinned ? ram : Math.max(resources.maximumRam ?? ram, ram),
    };
  }
  if (fits && (browser || holds(resources))) return resources;
  return recommendedForPlan(profileId, plan, browser);
}

type BrowserDefaultContext = {
  /** The draft whose saved destination has been restored, if any. */
  restoredFor: string | null;
  browserDefault: boolean | null;
  mode: LaunchDestinationState["mode"];
  selectedTarget: DeploymentTargetDto | null;
  plan: PlanInfo | null;
};

/** The draft with its browser default applied. A pure function of the draft
 * and its destination: applying it twice changes nothing, and it returns the
 * same draft when nothing changes. Until the owner chooses, the browser
 * follows the destination's default, but only a size that holds the browser
 * floor holds it: a custom size below the floor keeps the browser off and is
 * never raised, while a recommended size follows the default. */
function withBrowserDefault(current: LaunchDraft, context: BrowserDefaultContext): LaunchDraft {
  if (!current.profileId || !profileHasBrowser(current.profileId) || current.submittedDeployment) return current;
  const profileId = current.profileId;
  // Until a resumed draft's saved destination is restored, the hook still
  // reports its initial Hivra Cloud choice; a default derived from it would
  // be for a destination the owner did not pick.
  if (current.launchRequestId !== context.restoredFor) return current;
  const custom = current.resources.source === "custom";
  const browser = current.browserSource === "recommended" && context.browserDefault !== null
    ? context.browserDefault && (!custom || meetsFloor(profileId, current.resources, true))
    : current.browser;
  const resources = custom ? current.resources : resourcesForBrowser(
    profileId,
    current.resources,
    browser,
    context.plan,
    next => destinationHolds(context.mode, context.selectedTarget, context.plan, next),
  );
  if (browser === current.browser && sameLaunchSize(resources, current.resources)) return current;
  return { ...current, browser, resources };
}

/** The capacity a fresh draft records. The owner's destination stays selected
 * when they pick another profile, and the draft must say so: a reload
 * restores the draft's capacity, so recording Hivra Cloud here would silently
 * move the launch, and Codex's browser default with it. It records the owner's
 * own choice, not a placement the previous runtime forced. */
function freshDraftCapacity(choice: LaunchDestinationChoice): LaunchCapacityChoice {
  return choice.mode === "self-managed"
    ? { mode: "self-managed", targetId: choice.targetId }
    : { mode: "hivra-managed", targetId: null };
}

/** States what this launch needs next to what the plan can still hold for it:
 * the per-computer limit when that is what it exceeds, otherwise how much of
 * the plan's shared CPU or memory is still free. The two are never mixed into
 * one "left" figure (a per-computer cap is not what is left). */
function managedCapacityShortfall(
  label: string,
  resourceKind: LaunchResourceKind,
  resources: LaunchDraft["resources"],
  plan: PlanInfo & { usage: NonNullable<PlanInfo["usage"]> },
): string {
  const { usedCpu, usedRam } = plan.usage;
  const amount = (value: number) => Math.floor(value * 10 + 1e-9) / 10;
  const freeCpu = Math.max(0, plan.poolCpu - usedCpu);
  const freeRam = Math.max(0, plan.poolRam - usedRam);
  const needs = `${label} needs ${formatLaunchSize(resources.cpu, resources.ram)}.`;
  const overCap = resources.cpu > plan.maxCpuPerAgent || resources.ram > plan.maxRamPerAgent;
  const overPool = resources.cpu > freeCpu || resources.ram > freeRam;
  // On plans whose per-computer limit is the whole allowance (Free), "includes" says both.
  const capIsPool = plan.maxCpuPerAgent >= plan.poolCpu && plan.maxRamPerAgent >= plan.poolRam;
  if (overCap && !capIsPool) {
    return `${needs} Your ${plan.name} plan allows up to ${formatLaunchSize(plan.maxCpuPerAgent, plan.maxRamPerAgent)} for each ${resourceKind}.`;
  }
  if (overCap || overPool) {
    if (usedCpu === 0 && usedRam === 0) return `${needs} Your ${plan.name} plan includes ${formatLaunchSize(plan.poolCpu, plan.poolRam)}.`;
    const free = [
      resources.cpu > freeCpu ? `${amount(freeCpu)} of its ${amount(plan.poolCpu)} CPU free` : null,
      resources.ram > freeRam ? `${amount(freeRam)} of its ${amount(plan.poolRam)} GB free` : null,
    ].filter((part): part is string => part !== null);
    return `${needs} Your ${plan.name} plan has ${free.join(" and ")}.`;
  }
  return `${label} is set to use up to ${formatLaunchSize(resources.maximumCpu ?? resources.cpu, resources.maximumRam ?? resources.ram)}. Your ${plan.name} plan allows up to ${formatLaunchSize(plan.maxCpuPerAgent, plan.maxRamPerAgent)} for each ${resourceKind}.`;
}

function stepBack(stage: LaunchStage): LaunchStage {
  return stage === "plan" || stage === "review" ? "choose" : stage;
}

/** The journey has two steps, Choose and Review. A "plan" stage saved by an
 * earlier version is the same screen as Review now. */
function withCurrentStage(draft: LaunchDraft): LaunchDraft {
  return draft.stage === "plan" ? { ...draft, stage: "review" } : draft;
}

type HistoryStage = "choose" | "review";
const HISTORY_STAGES: readonly HistoryStage[] = ["choose", "review"];
/** Stage names links and history entries used before Choose and Plan were merged. */
const LEGACY_HISTORY_STAGES: Readonly<Record<string, HistoryStage>> = {
  type: "choose",
  profile: "choose",
  plan: "review",
  capacity: "review",
};
const HISTORY_STAGE_KEY = "hivraLaunchStage";
const HISTORY_PUSHED_KEY = "hivraLaunchPushed";
/** The catalog page open on the Choose step, kept on its own history entry so
 * the system back gesture returns to the list. */
const HISTORY_ABOUT_KEY = "hivraLaunchAbout";

function historyAbout(): LaunchProfileId | null {
  const about = (window.history.state as Record<string, unknown> | null)?.[HISTORY_ABOUT_KEY];
  return isLaunchProfileId(about) ? about : null;
}

function parseHistoryStage(value: unknown): HistoryStage | null {
  const stage = HISTORY_STAGES.find(candidate => candidate === value);
  if (stage) return stage;
  return typeof value === "string" && Object.hasOwn(LEGACY_HISTORY_STAGES, value) ? LEGACY_HISTORY_STAGES[value] : null;
}

function currentHistoryEntry(): { stage: HistoryStage | null; pushed: boolean } {
  const state = window.history.state as Record<string, unknown> | null;
  return {
    stage: parseHistoryStage(state?.[HISTORY_STAGE_KEY] ?? new URLSearchParams(window.location.search).get("stage")),
    pushed: state?.[HISTORY_PUSHED_KEY] === true,
  };
}

/** Query params that only mean something on arrival from a detour (the
 * draft an upgrade started from, and the plan it moved to). The journey's own
 * history entries drop them, so a reload doesn't announce the upgrade again. */
const ARRIVAL_PARAMS = ["draft", "upgraded"] as const;

// Each forward step gets its own history entry so the Android back gesture
// and iOS edge swipe step back through the journey instead of leaving it.
// Next's patched pushState/replaceState keep its router state in sync.
function writeStageHistory(stage: LaunchStage, mode: "push" | "replace") {
  if (typeof window === "undefined" || stage === "launch") return;
  const entry = currentHistoryEntry();
  const url = new URL(window.location.href);
  const arrived = ARRIVAL_PARAMS.some(key => url.searchParams.has(key));
  if (mode === "replace" && entry.stage === stage && !arrived) return;
  for (const key of ARRIVAL_PARAMS) url.searchParams.delete(key);
  url.searchParams.set("stage", stage);
  const href = `${url.pathname}${url.search}${url.hash}`;
  const data = { [HISTORY_STAGE_KEY]: stage, [HISTORY_PUSHED_KEY]: mode === "push" || entry.pushed };
  if (mode === "push") window.history.pushState(data, "", href);
  else window.history.replaceState(data, "", href);
}

// A stage restored from history must still have the choices it depends on.
function reachableStage(stage: HistoryStage, draft: LaunchDraft): HistoryStage {
  if (stage === "choose" || !draft.profileId) return "choose";
  return stage;
}

// "plan" is the old name of the Review screen, so it sits where Review does.
const STAGE_ORDER: Readonly<Record<Exclude<LaunchStage, "launch">, number>> = { choose: 0, plan: 1, review: 1 };

/** Brings the current history entry in line with the step on screen after
 * one of the journey's own Back pops lands. The owner may have pressed Back
 * again (or taken another step) before it did: pop again past an entry the
 * journey pushed for a step they left, push for a step they moved on to, and
 * otherwise rewrite the entry in place. Returns true when it popped again. */
function catchUpHistory(shown: LaunchStage | null): boolean {
  if (!shown || shown === "launch") return false;
  const entry = currentHistoryEntry();
  if (entry.stage === shown) return false;
  if (entry.stage && entry.pushed && STAGE_ORDER[entry.stage] > STAGE_ORDER[shown]) {
    window.history.back();
    return true;
  }
  writeStageHistory(shown, entry.stage && STAGE_ORDER[entry.stage] < STAGE_ORDER[shown] ? "push" : "replace");
  return false;
}

/** A partly created launch stays on the draft through Back and history:
 * it is the owner's way to open and delete what was created. */
function keptResult(draft: LaunchDraft): LaunchDraft["result"] {
  return draft.result?.status === "error" ? draft.result : null;
}

const JOURNEY_STEPS = ["Choose", "Review"] as const;

function visibleStep(stage: LaunchStage): number {
  return stage === "choose" ? 0 : 1;
}

// ── Choose ──────────────────────────────────────────────────────────────────

/** Tiles whose server-only form says so in one line and offers to add one. */
const SERVER_ONLY_TILES: ReadonlySet<LaunchProfileId> = new Set(["linux-terminal"]);

function tileDescription(tile: ChooseTile, managedLinuxSandboxEligible: boolean): string {
  return tile.id === "linux-terminal" && managedLinuxSandboxEligible
    ? "One-shot shell commands and a persistent workspace. Managed access is limited and requires a paid plan."
    : tile.description;
}

function tileHostingScent(subject: ReturnType<typeof launchProfileFitSubject>, selfHosted: boolean): string | null {
  if (selfHosted) return "My server";
  const hasCloud = subject.hivraCloud !== "unavailable";
  if (hasCloud && subject.ownServer) return "Hivra Cloud · My server";
  if (hasCloud) return "Hivra Cloud";
  if (subject.ownServer) return "My server";
  return null;
}

/** The owner's Capacity page, opened for this runtime when it can use a
 * server they connect. */
function capacitySetupHrefFor(profileId: LaunchProfileId | null): string {
  if (!profileId) return "/dashboard/infrastructure";
  const runtime = PROFILE_DETAILS[profileId].placementRuntimeId;
  if (runtime === "windows-installer") return buildInfrastructureSetupHref("windows", { unified: true });
  if (runtime === "linux-desktop" || runtime === "linux-terminal" || isPortableAgentLaunchId(runtime)) {
    return buildInfrastructureSetupHref(runtime, { unified: true });
  }
  return "/dashboard/infrastructure";
}

/** What the capacity sheet sets up for: the launch's own runtime, when a server can run it. */
function capacityResourceFor(profileId: LaunchProfileId | null) {
  if (!profileId) return null;
  const runtime = PROFILE_DETAILS[profileId].placementRuntimeId;
  return parsePortableLaunchResourceId(runtime === "windows-installer" ? "windows" : runtime);
}

/** Copy for a profile's optional browser. */
function browserCopy(profileId: LaunchProfileId): string {
  const name = PROFILE_DETAILS[profileId].name;
  return profileId === "openclaw"
    ? "A real Chrome with a live view you can watch and sign in to. OpenClaw acts in that signed-in session."
    : `Lets ${name} open and use a web browser on its computer.`;
}

/** Plain words for the receipt phase a launch in flight last reported. */
function observedLaunchText(observation: LaunchObservation | null, resend: boolean): string {
  if (observation?.kind === "waiting-for-room") {
    return "All our servers are busy right now. Your agent is in line and starts by itself as soon as one has room. Keep this page open.";
  }
  if (observation?.kind === "checking-host") return "Checking your Linux host is still ready before Hivra starts the sandbox.";
  if (observation?.kind === "receipt") {
    if (observation.phase === "reserved") return "Hivra has recorded the request and is creating the computer.";
    if (observation.phase === "bound") return "The computer exists. Hivra is finishing the launch record.";
    return "Hivra is checking the computer's state with its server.";
  }
  return resend
    ? "Sent to Hivra. Waiting for Hivra to record the request."
    : "Sent to Hivra. It answers once the computer is created, which can take a few minutes.";
}

function elapsedSince(at: number, now: number): string {
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

/** Time since the request was sent: an observed fact, never a guess at progress.
 * It owns its own clock so the rest of the journey does not re-render each second. */
function SentAgo({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useInterval(() => setNow(Date.now()), 1000);
  return <>{elapsedSince(since, now)}</>;
}

/** Records a funnel moment once it is on screen, once per key: later
 * renders with the same key describe the same moment. */
function FunnelMoment({ momentKey, event, properties }: {
  momentKey: string;
  event: LaunchFunnelEvent;
  properties: Record<string, unknown>;
}) {
  useOncePerKey(momentKey, () => {
    captureLaunchEventOnce(momentKey, event, properties);
  });
  return null;
}

function FitBadge({ fit }: { fit: LaunchFit | null }) {
  if (!fit) return <em className={styles.fitBadge} data-tone="checking">Checking fit…</em>;
  return <em className={styles.fitBadge} data-tone={fit.tone}>{fit.label}</em>;
}

function LoadingDraft() {
  return (
    <main className={styles.page}>
      <div className={styles.loading} role="status">
        <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0 }}><ThinkingOrb state="searching" size={20} /></span> Restoring your launch
      </div>
    </main>
  );
}

function Stepper({ current }: { current: number }) {
  return (
    <ol className={styles.progress} aria-label="Launch steps">
      {JOURNEY_STEPS.map((label, index) => (
        <li key={label} aria-current={index === current ? "step" : undefined} data-complete={index < current}>
          <span className={styles.stepNumber} aria-hidden>{index < current ? <Check size={12} /> : index + 1}</span>
          <span>{label}</span>
        </li>
      ))}
    </ol>
  );
}

type ResumeChoice = { stored: LaunchDraft; fresh: LaunchDraft };

type LaunchedScreenProps = {
  name: string;
  href: string;
  readiness: { ready: boolean; checking: boolean; recheck: () => void; failed?: boolean };
  /** The primary action once the agent answers. */
  readyLabel: string;
  /** A secondary link shown once ready, when the agent has one. */
  extraLink?: { href: string; label: string };
  onLeave: () => void;
  onStartNew: () => void;
};

/** The calm screen after an agent launch: Setting up, then Ready. The primary
 * action is offered only once the agent can answer; until then the owner can
 * still open it to watch it start. */
function LaunchedScreen({ name, href, readiness, readyLabel, extraLink, onLeave, onStartNew }: LaunchedScreenProps) {
  const { ready, checking, recheck, failed } = readiness;
  const [startedAt] = useState(() => Date.now());
  const { active: readyImpactActive, className: readyImpactClass, trigger: triggerReadyImpact } = useImpactFrame("ok");
  const prevReadyRef = useRef(ready);

  useEffect(() => {
    if (!prevReadyRef.current && ready) {
      triggerReadyImpact();
    }
    prevReadyRef.current = ready;
  }, [ready, triggerReadyImpact]);
  if (failed) {
    return (
      <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-accepted-heading" aria-live="polite">
        <span className={styles.eyebrow}>Didn&apos;t start</span>
        <h1 id="launch-accepted-heading">{name} couldn&apos;t start.</h1>
        <p>Something went wrong while setting up its computer. Open it to see what happened and remove it, then try again.</p>
        <Link className={styles.secondaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
          Open {name}
        </Link>
        <button type="button" className={styles.outcomeLink} onClick={onStartNew}>Launch something else</button>
      </section>
    );
  }
  return (
    <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-accepted-heading" aria-live="polite">
      <span
        className={[styles.successIcon, readyImpactClass].filter(Boolean).join(" ")}
        data-testid="launch-success-icon"
        data-impact={readyImpactActive ? "ok" : undefined}
      >
        <Check size={24} aria-hidden />
      </span>
      <span className={styles.eyebrow}>{ready ? "Ready" : "Setting up"}</span>
      <h1 id="launch-accepted-heading">{ready ? "Your agent's computer is ready." : `${name} is setting up.`}</h1>
      <p>{ready
        ? "Open your agent and start working. You can return to the same computer from your browser whenever it's running."
        : "Setting up your computer and starting the app. You can safely close this tab, and we'll email you the moment it's live and ready to open."}</p>
      {ready ? (
        <>
          <Link className={styles.primaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
            {readyLabel} <ArrowRight size={15} aria-hidden />
          </Link>
          {extraLink ? <Link className={styles.outcomeLink} href={extraLink.href} onClick={onLeave}>{extraLink.label}</Link> : null}
        </>
      ) : (
        <>
          {checking ? (
            <p className={styles.observed} role="status">
              <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0, verticalAlign: "middle" }}>
                <ThinkingOrb state="connecting" size={20} />
              </span>{" "}
              Checking whether you can open your agent (<SentAgo since={startedAt} />)
            </p>
          ) : (
            <p className={styles.observed} role="status">
              Hivra couldn&apos;t confirm that your agent was ready to open and has stopped checking.{" "}
              <button type="button" className={styles.outcomeLink} onClick={recheck}>Check again</button>
            </p>
          )}
          <Link className={styles.secondaryAction} data-testid="launch-primary-action" href={href} onClick={onLeave}>
            Open {name} now
          </Link>
        </>
      )}
      <button type="button" className={styles.outcomeLink} onClick={onStartNew}>Launch something else</button>
    </section>
  );
}

/** A Hermes agent on the instances lane. Ready when its workspace answers. */
function HermesLaunched({ name, instanceId, href, onLeave, onStartNew }: {
  name: string; instanceId: string; href: string; onLeave: () => void; onStartNew: () => void;
}) {
  const readiness = useHermesWorkspaceReadiness(instanceId);
  const telegramHref = `${href}${href.includes("?") ? "&" : "?"}connect=telegram`;
  return (
    <LaunchedScreen name={name} href={href} readiness={readiness} readyLabel="Open my agent"
      extraLink={{ href: telegramHref, label: "Also chat from Telegram" }} onLeave={onLeave} onStartNew={onStartNew} />
  );
}

/** Any other agent the launch created. Ready once its record says running with
 * a chat address, the same bar the agent page uses. */
function AgentLaunched({ name, agentId, href, readyLabel, onLeave, onStartNew }: {
  name: string; agentId: string; href: string; readyLabel: string; onLeave: () => void; onStartNew: () => void;
}) {
  const readiness = useAgentRunningReadiness(agentId);
  return <LaunchedScreen name={name} href={href} readiness={readiness} readyLabel={readyLabel} onLeave={onLeave} onStartNew={onStartNew} />;
}

/** What a connected server needs before it can run this profile. */
function ownServerNeeds(profileId: LaunchProfileId | null): string {
  return profileId === "linux-terminal" || profileId === "claude-code-sandbox"
    ? "Linux Sandbox needs an Ubuntu server connected with the one-command setup."
    : "This needs a Proxmox VE server connected with SSH details. An Ubuntu server connected with the one-command setup only runs Linux Sandbox.";
}

export function LaunchJourney(
  { preparedProfiles = [], legacyHermesLane = false, managedLinuxSandboxEligible = false, catalogCertifier = false, claudeSandboxTargetId }: {
    preparedProfiles?: readonly ("omarchy" | "windows")[];
    /**
     * Tests only: launch Hermes on the old instances lane. Every real launch
     * uses the Hermes computer lane; the old lane's launch path is kept, and
     * tested, until it is deleted.
     */
    legacyHermesLane?: boolean;
    managedLinuxSandboxEligible?: boolean;
    catalogCertifier?: boolean;
    claudeSandboxTargetId?: string;
  },
) {
  const router = useRouter();
  const primaryHitstop = useHitstopPress();
  const searchParams = useSearchParams();
  const { isLoaded: authLoaded, userId } = useAuth();
  // Drafts are saved per owner in this browser; undefined until auth says who.
  const ownerId: string | null | undefined = authLoaded ? userId ?? null : undefined;
  const storageOwner = ownerId ?? null;
  const selfHosted = isLocalAuthMode();
  const [draft, setDraft] = useState<LaunchDraft | null>(null);
  // A new launch link found an unfinished draft; the owner picks which to keep.
  const [resumeChoice, setResumeChoice] = useState<ResumeChoice | null>(null);
  const [plan, setPlan] = useState<PlanInfo | null>(null);
  const [planChecked, setPlanChecked] = useState(false);
  const [planCheckRevision, setPlanCheckRevision] = useState(0);
  const [existingNames, setExistingNames] = useState<string[] | null>(null);
  const [whereExpanded, setWhereExpanded] = useState(false);
  const [customizeOpen, setCustomizeOpen] = useState(false);
  // Each setting on Review has its own Change button; several can be open.
  const [sizeExpanded, setSizeExpanded] = useState(false);
  const [windowsImages, setWindowsImages] = useState<Array<{ volume: string; name: string; sizeBytes: number; modifiedAtSeconds: number; fileIdentitySha256: string; source: "unknown" | "windows-11" | "windows-server-evaluation" }>>([]);
  const [windowsIsoStorages, setWindowsIsoStorages] = useState<Array<{ id: string; label: string }>>([]);
  const [windowsImagesLoading, setWindowsImagesLoading] = useState(false);
  const [windowsImagesError, setWindowsImagesError] = useState<string | null>(null);
  const [windowsInventoryRevision, setWindowsInventoryRevision] = useState(0);
  const [windowsDownloadSource, setWindowsDownloadSource] = useState<"windows-11" | "windows-server-evaluation">("windows-11");
  const [windowsDownloadUrl, setWindowsDownloadUrl] = useState("");
  const [windowsDownloadStorage, setWindowsDownloadStorage] = useState("");
  const [windowsDownloadTask, setWindowsDownloadTask] = useState<{ taskId: string; state: "queued" | "running" | "succeeded" | "failed"; bytesDownloaded: number; message: string | null } | null>(null);
  const [windowsDownloadStarting, setWindowsDownloadStarting] = useState(false);
  // The draft whose saved destination has been restored into the destination
  // hook. State, not a ref: the browser default waits on it and must re-run
  // once it lands.
  const [restoredDestinationFor, setRestoredDestinationFor] = useState<string | null>(null);
  // Model access evidence: the owner's Hivra credit balance and the keys saved
  // in their Vault (listed without the keys themselves).
  const [observedCredits, setCreditsBalance] = useState<CreditsBalance>({ state: "loading" });
  // Token geo-policy: a viewer it blocks (or while it is still checking) sees
  // and bills card credits only, as the welcome deploy form does. "allowed"
  // at once while the policy is dormant.
  const tokenPaymentsShown = useTokenGeoAccess().status === "allowed";
  const creditsBalance = useMemo<CreditsBalance>(
    () => tokenPaymentsShown || observedCredits.state !== "known"
      ? observedCredits
      : { ...observedCredits, hermesosMicroUsd: 0 },
    [observedCredits, tokenPaymentsShown],
  );
  const [creditsRevision, setCreditsRevision] = useState(0);
  const [savedKeys, setSavedKeys] = useState<SavedModelKey[]>([]);
  // A key pasted for one launch, held only in this page's memory. It is never
  // written to the draft, and it belongs to the launch it was typed for.
  const [pastedKey, setPastedKey] = useState<{ launchRequestId: string; value: string } | null>(null);
  const [depositOpen, setDepositOpen] = useState(false);
  const [observation, setObservation] = useState<LaunchObservation | null>(null);
  const [reconciling, setReconciling] = useState(false);
  const [reconcileNote, setReconcileNote] = useState<string | null>(null);
  // Shared Memory (Canary): best-effort check for personal auto-join default or inline opt-in.
  const [sharedMemoryAutoJoin, setSharedMemoryAutoJoin] = useState(false);
  const [sharedMemoryEnabled, setSharedMemoryEnabled] = useState(true);
  const [sharedMemoryCanOptIn, setSharedMemoryCanOptIn] = useState(false);
  const [sharedMemoryOptingIn, setSharedMemoryOptingIn] = useState(false);
  const [sharedMemoryOptInError, setSharedMemoryOptInError] = useState<string | null>(null);
  // The prepared desktop computer (Omarchy) is offered only where this
  // deployment holds a slot it can claim. The page reads that from the same
  // server configuration the claim route uses, so the tile cannot appear where
  // the claim would answer 503.
  const preparedCanaryAvailable = preparedProfiles.includes("omarchy");
  // The name Hivra picked for a draft before the owner's existing names had
  // loaded, so it can be renumbered once they do if the owner kept it.
  const autoNameRef = useRef<{ launchRequestId: string; name: string } | null>(null);
  // Set while a history pop the journey's own Back started is in flight.
  const ownBackPendingRef = useRef(false);
  // The step on screen, for catching the history up when that pop lands.
  const shownStageRef = useRef<LaunchStage | null>(null);
  const journeyRef = useRef<HTMLElement | null>(null);
  // The catalog view of Choose (off unless its switch is on): a search and
  // filters over the tiles, and a page for each one before Review.
  const catalogOn = isLaunchCatalogEnabled();
  const [catalogFilter, setCatalogFilter] = useState<CatalogFilter>(NO_CATALOG_FILTER);
  const deferredCatalogQuery = useDeferredValue(catalogFilter.query);
  const effectiveCatalogFilter = useMemo<CatalogFilter>(
    () => (deferredCatalogQuery === catalogFilter.query ? catalogFilter : { ...catalogFilter, query: deferredCatalogQuery }),
    [catalogFilter, deferredCatalogQuery],
  );
  const [aboutId, setAboutId] = useState<LaunchProfileId | null>(null);
  const catalogFilterKey = JSON.stringify(catalogFilter);
  const [catalogPagination, setCatalogPagination] = useState<{ key: string; limit: number }>({
    key: catalogFilterKey,
    limit: 48,
  });
  const catalogVisibleLimit = catalogPagination.key === catalogFilterKey ? catalogPagination.limit : 48;
  // Agent types by how many people use each, most first. Empty until it is read, and where nothing is known.
  const [useOrder, setUseOrder] = useState<readonly string[]>([]);
  const activeStage = resumeChoice ? "resume" : draft?.stage;
  const activeOutcome = activeStage === "launch" ? draft?.launchState : null;

  useEffect(() => {
    if (!activeStage) return;
    const heading = journeyRef.current?.querySelector("h1");
    if (!heading) return;
    // Announce client-side step changes and bring an offscreen heading into
    // view. Ordinary draft edits and capacity refreshes must not steal focus.
    heading.tabIndex = -1;
    heading.focus();
  }, [activeStage, activeOutcome]);
  const targetValues = searchParams?.getAll("targetId") ?? [];
  const targetValuesKey = targetValues.join("\u0000");
  const requestedKindParam = searchParams?.get("kind") ?? null;
  const githubParam = parseGitHubRepoUrl(searchParams?.get("github") ?? "")?.normalizedUrl ?? null;
  // `agent=` is the short deep-link spelling of `profile=` (Venice links).
  const requestedProfileParam = searchParams?.get("profile") ?? parseAgentParam(searchParams?.get("agent"));
  const inferenceParam = parseVeniceInference(searchParams?.get("inference"));
  const refParam = searchParams?.get("ref") ?? null;
  const codeParam = searchParams?.get("code") ?? null;
  useEffect(() => {
    captureVeniceAttribution(attributionFromParams(key => key === "ref" ? refParam : key === "code" ? codeParam : null));
  }, [refParam, codeParam]);
  const startParam = searchParams?.get("start") ?? null;
  const draftParam = searchParams?.get("draft") ?? null;
  const upgradedParam = searchParams?.get("upgraded") ?? null;
  // "Start from a template": the template's own agent, under its name.
  const templateParam = safeTemplateRef(searchParams?.get("template"));
  const templateTokenParam = safeTemplateRef(searchParams?.get("templateToken"));
  const [templateLookup, setTemplateLookup] = useState<{ ref: string; result: LaunchTemplateLookup | null } | null>(null);
  const [templateLookupRevision, setTemplateLookupRevision] = useState(0);
  useEffect(() => {
    if (!templateParam) {
      setTemplateLookup(null);
      return;
    }
    let active = true;
    setTemplateLookup({ ref: templateParam, result: null });
    void loadLaunchTemplate(templateParam, templateTokenParam).then(result => {
      if (active) setTemplateLookup({ ref: templateParam, result });
    });
    return () => { active = false; };
  }, [templateParam, templateTokenParam, templateLookupRevision]);
  // Settled for the template this link names; null while it loads.
  const templateResult = templateParam && templateLookup?.ref === templateParam ? templateLookup.result : null;
  const linkedTemplate: LaunchTemplate | null = templateResult?.status === "found" ? templateResult.template : null;
  const templateProblem = templateResult && templateResult.status !== "found" ? templateResult : null;
  const fromLiteParam = safeLiteAgentRef(searchParams?.get("fromLite"));
  const [liteHandoffLookup, setLiteHandoffLookup] = useState<{ ref: string; result: LiteHandoffLookup | null } | null>(null);
  const [liteHandoffRevision, setLiteHandoffRevision] = useState(0);
  useEffect(() => {
    if (!fromLiteParam) {
      setLiteHandoffLookup(null);
      return;
    }
    let active = true;
    setLiteHandoffLookup({ ref: fromLiteParam, result: null });
    void loadLiteLaunchHandoff(fromLiteParam).then((result) => {
      if (active) setLiteHandoffLookup({ ref: fromLiteParam, result });
    });
    return () => { active = false; };
  }, [fromLiteParam, liteHandoffRevision]);
  const liteHandoffResult = fromLiteParam && liteHandoffLookup?.ref === fromLiteParam ? liteHandoffLookup.result : null;
  const linkedLiteHandoff = liteHandoffResult?.status === "found" ? liteHandoffResult.handoff : null;
  const liteHandoffProblem = liteHandoffResult && liteHandoffResult.status !== "found" ? liteHandoffResult : null;
  // Read on arrival and kept: the journey's own history writes drop these
  // params, and the draft and notice they describe must not change with them.
  const [arrival, setArrival] = useState<LaunchArrival | null>(() => parseLaunchArrival(draftParam, upgradedParam));
  useEffect(() => {
    const next = parseLaunchArrival(draftParam, upgradedParam);
    if (!next) return;
    setArrival(current => current
      && current.draftId === next.draftId
      && Boolean(current.upgrade) === Boolean(next.upgrade)
      && current.upgrade?.target === next.upgrade?.target ? current : next);
  }, [draftParam, upgradedParam]);
  const returningDraftId = arrival?.draftId ?? null;
  const upgradeReturn = arrival?.upgrade ?? null;
  const handoff = useMemo(
    () => parseLaunchTargetHandoff(targetValues),
    // The key represents the complete ordered query input.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [targetValuesKey],
  );
  const profile = draft?.profileId ? PROFILE_DETAILS[draft.profileId] : null;
  const destination = useLaunchDestination(profile?.placementRuntimeId ?? null, {
    handoff,
    // A self-managed-only profile opens on the owner's infrastructure even
    // before a compatible host exists. Linux Sandbox is the exception only
    // when the server says this deployment's managed sandbox lane is configured.
    managedAvailable: profile?.managedCapacity !== "self-managed-only"
      || (draft?.profileId === "linux-terminal" && managedLinuxSandboxEligible),
    // Hermes and DeepSeek Harness run on Hivra Cloud only, whatever was chosen for another agent.
    selfManagedAvailable: !runsOnHivraCloudOnly(draft?.profileId ?? null),
    // Hivra Cloud needs a paid plan, so a Free account opens on a ready host
    // it connected instead of on a plan blocker.
    preferSelfManaged: planChecked && Boolean(plan?.usage) && !isPaidPlan(plan),
    targetKind: profile?.placementRuntimeId === "linux-terminal" ? "gvisor" : "any",
    lockedTargetId: draft?.profileId === "claude-code-sandbox" ? claudeSandboxTargetId : undefined,
  });

  // DigitalOcean Managed Agents teams the owner connected. They run a
  // DigitalOcean sandbox, not a host, so they are read on their own and never
  // enter the host destination list.
  const [digitalOceanTeams, setDigitalOceanTeams] = useState<{ state: "loading" | "ready" | "failed"; targets: DigitalOceanDeploymentTargetDto[] }>(
    () => ({ state: selfHosted ? "ready" : "loading", targets: [] }),
  );
  useEffect(() => {
    if (selfHosted) return;
    const controller = new AbortController();
    listManagedSessions(controller.signal)
      .then(result => { if (!controller.signal.aborted) setDigitalOceanTeams({ state: "ready", targets: result.targets }); })
      .catch(() => { if (!controller.signal.aborted) setDigitalOceanTeams({ state: "failed", targets: [] }); });
    return () => controller.abort();
  }, [selfHosted]);
  // Capacity set up without leaving the launch (slice 10).
  const [capacitySheetOpen, setCapacitySheetOpen] = useState(false);
  const digitalOceanHarness = digitalOceanHarnessFor(draft?.profileId ?? null);
  const digitalOceanChoices = digitalOceanHarness
    ? digitalOceanTeams.targets.filter(target => digitalOceanTargetRuns(target, digitalOceanHarness))
    : [];
  const digitalOceanLane = draft?.capacity.mode === "digitalocean";
  const digitalOceanTarget = digitalOceanLane
    ? digitalOceanChoices.find(target => target.id === draft?.capacity.targetId) ?? null
    : null;
  const digitalOceanBalance = useDigitalOceanBalance(digitalOceanTarget?.connectionId ?? "",
    Boolean(digitalOceanTarget) && draft?.stage !== "launch");
  /** The DigitalOcean team a profile can run on, from an earlier choice or the card that handed it over. */
  const digitalOceanTeamFor = (profileId: LaunchProfileId, targetId: string | null | undefined) => {
    const harness = digitalOceanHarnessFor(profileId);
    return harness && targetId
      ? digitalOceanTeams.targets.find(target => target.id === targetId && digitalOceanTargetRuns(target, harness)) ?? null
      : null;
  };

  useEffect(() => {
    const selected = destination.deployment;
    if (draft?.profileId !== "windows" || selected?.mode !== "self-managed") {
      setWindowsImages([]);
      setWindowsIsoStorages([]);
      setWindowsImagesError(null);
      setWindowsImagesLoading(false);
      return;
    }
    const controller = new AbortController();
    const query = new URLSearchParams({
      connectionId: selected.connectionId,
      targetId: selected.targetId,
      expectedConnectionRevision: String(selected.expectedConnectionRevision),
    });
    setWindowsImagesLoading(true);
    setWindowsImagesError(null);
    fetch(`/api/hivra/windows/iso-images?${query}`, { cache: "no-store", signal: controller.signal })
      .then(async response => {
        const payload = await response.json().catch(() => null) as {
          success?: boolean;
          error?: string;
          data?: {
            images?: Array<{ volume: string; name: string; sizeBytes: number; modifiedAtSeconds: number; fileIdentitySha256: string; source: "unknown" | "windows-11" | "windows-server-evaluation" }>;
            storages?: Array<{ id: string; label: string }>;
          };
        } | null;
        if (!response.ok || payload?.success !== true) {
          throw new Error(payload?.error || "Windows ISO inventory could not be loaded.");
        }
        return { images: payload.data?.images ?? [], storages: payload.data?.storages ?? [] };
      })
      .then(({ images, storages }) => {
        if (!controller.signal.aborted) {
          setWindowsImages(images);
          setWindowsIsoStorages(storages);
          setWindowsDownloadStorage(current => storages.some(storage => storage.id === current) ? current : (storages[0]?.id ?? ""));
          setWindowsImagesLoading(false);
        }
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setWindowsImages([]);
          setWindowsIsoStorages([]);
          setWindowsImagesError(error instanceof Error ? error.message : "Windows ISO inventory could not be loaded.");
          setWindowsImagesLoading(false);
        }
      });
    return () => controller.abort();
  }, [destination.deployment, draft?.profileId, windowsInventoryRevision]);

  useEffect(() => {
    const saved = draft?.windowsIsoDownload;
    if (!saved || (windowsDownloadTask && windowsDownloadTask.taskId === saved.taskId)) return;
    setWindowsDownloadSource(saved.source);
    setWindowsDownloadStorage(saved.storage);
    setWindowsDownloadTask({ taskId: saved.taskId, state: saved.state, bytesDownloaded: 0, message: null });
  }, [draft?.windowsIsoDownload, windowsDownloadTask]);

  useEffect(() => {
    const deployment = destination.deployment;
    if (!windowsDownloadTask || !["queued", "running"].includes(windowsDownloadTask.state)) return;
    const savedBinding = draft?.windowsIsoDownload?.taskId === windowsDownloadTask.taskId ? draft.windowsIsoDownload : null;
    const binding = savedBinding ?? (deployment?.mode === "self-managed" ? deployment : null);
    if (!binding) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const query = new URLSearchParams({
        connectionId: binding.connectionId,
        targetId: binding.targetId,
        expectedConnectionRevision: String(binding.expectedConnectionRevision),
        taskId: windowsDownloadTask.taskId,
      });
      fetch(`/api/hivra/windows/iso-downloads?${query}`, { cache: "no-store", signal: controller.signal })
        .then(async response => {
          const payload = await response.json().catch(() => null) as { success?: boolean; error?: string; data?: typeof windowsDownloadTask } | null;
          if (!response.ok || payload?.success !== true || !payload.data) throw new Error(payload?.error || "Download progress could not be loaded.");
          return payload.data;
        })
        .then(status => {
          if (controller.signal.aborted) return;
          setWindowsDownloadTask(status);
          if (status.state === "succeeded" || status.state === "failed") {
            setDraft(current => current ? { ...current, windowsIsoDownload: null } : current);
            if (status.state === "succeeded") setWindowsInventoryRevision(value => value + 1);
          } else {
            const activeState: "queued" | "running" = status.state === "queued" ? "queued" : "running";
            setDraft(current => current?.windowsIsoDownload?.taskId === status.taskId
              ? { ...current, windowsIsoDownload: { ...current.windowsIsoDownload, state: activeState } }
              : current);
          }
        })
        .catch(error => {
          if (!controller.signal.aborted) setWindowsImagesError(error instanceof Error ? error.message : "Download progress could not be loaded.");
        });
    }, 2_000);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [destination.deployment, draft?.windowsIsoDownload, windowsDownloadTask]);

  // Keyed on the launch-intent params only: the stage param written into the
  // URL for back/forward must not re-run this and replace the draft. Waits
  // for the signed-in owner, whose drafts are the only ones it may read.
  useEffect(() => {
    if (ownerId === undefined) return;
    if (templateParam && !templateResult) return;
    if (fromLiteParam && !liteHandoffResult) return;
    const hermesProfile = legacyHermesLane ? "hermes" : HERMES_LAUNCH_PROFILE;
    const saved = readLaunchDraft(ownerId);
    const stored = saved ? withHermesLane(saved, hermesProfile) : null;
    const requestedProfileId = isLaunchProfileId(requestedProfileParam) ? requestedProfileParam : null;
    // A deep link to the prepared Canary computer is ignored where it cannot
    // be claimed, so the link lands on Choose instead of an unusable profile.
    // Read directly: this effect only ever runs on the client.
    const linkedProfile = linkedTemplate?.profileId
      ?? (requestedProfileId === "omarchy" && !preparedCanaryAvailable ? null : requestedProfileId);
    const linkedManifest = getCatalogAppManifest(linkedProfile);
    const requestedProfile = linkedManifest && !isCatalogAppLaunchable(linkedManifest, catalogCertifier && !selfHosted)
      ? null : linkedProfile === "hermes" || linkedProfile === "hermes-computer" ? hermesProfile : linkedProfile;
    const freshFromIntent = (): LaunchDraft => {
      const next = createLaunchDraft();
      if (!requestedProfile) return next;
      const details = PROFILE_DETAILS[requestedProfile];
      const nameLimit = requestedProfile === "hermes" ? HERMES_NAME_MAX_LENGTH : LAUNCH_NAME_MAX_LENGTH;
      const handoffName = details.resourceKind === "agent" && linkedLiteHandoff
        ? linkedLiteHandoff.name.slice(0, nameLimit).trimEnd() || null
        : null;
      const name = linkedTemplate?.name ?? handoffName ?? defaultLaunchName(requestedProfile, []);
      if (!linkedTemplate?.name && !handoffName) autoNameRef.current = { launchRequestId: next.launchRequestId, name };
      return withVeniceInference({
        ...next,
        stage: "review",
        resourceKind: details.resourceKind,
        profileId: requestedProfile,
        name,
        resources: { ...details.recommended },
        template: linkedTemplate ? { id: linkedTemplate.id, name: linkedTemplate.name } : null,
        liteHandoff: linkedLiteHandoff ?? null,
      }, inferenceParam);
    };
    // A URL already carrying our stage is a return to the journey, not a new preset.
    const insideJourney = new URLSearchParams(window.location.search).has("stage");
    let initial: LaunchDraft;
    if (stored && (stored.launchState === "uncertain" || stored.launchState === "submitting")) {
      // A launch whose outcome is unknown is never set aside for a new one.
      initial = stored;
    } else if (stored && returningDraftId === stored.launchRequestId) {
      // Back from an upgrade this draft started.
      initial = stored;
    } else if (startParam === "1" || requestedProfile) {
      if (isUnfinishedLaunchDraft(stored)) {
        const linkedAccess = withVeniceInference(stored, inferenceParam).modelAccess;
        if (startParam !== "1" && stored.profileId === requestedProfile
          && (stored.template?.id ?? null) === (linkedTemplate?.id ?? null)
          && (stored.liteHandoff?.liteAgentId ?? null) === (linkedLiteHandoff?.liteAgentId ?? null)
          && (insideJourney || (stored.modelAccess.mode === linkedAccess.mode && stored.modelAccess.provider === linkedAccess.provider))) {
          initial = stored;
        } else {
          setDraft(null);
          setResumeChoice({ stored, fresh: freshFromIntent() });
          return;
        }
      } else {
        initial = freshFromIntent();
      }
    } else if (linkedLiteHandoff) {
      if (insideJourney && stored && stored.liteHandoff?.liteAgentId === linkedLiteHandoff.liteAgentId) {
        initial = stored;
      } else if (isUnfinishedLaunchDraft(stored) && stored.liteHandoff?.liteAgentId !== linkedLiteHandoff.liteAgentId) {
        setDraft(null);
        setResumeChoice({
          stored,
          fresh: {
            ...createLaunchDraft(),
            liteHandoff: linkedLiteHandoff,
          },
        });
        return;
      } else {
        initial = {
          ...createLaunchDraft(),
          liteHandoff: linkedLiteHandoff,
        };
      }
    } else {
      // A plain Launch link names nothing, so it opens Choose with nothing
      // picked, whatever an earlier visit left saved. Only a reload or a
      // history step inside the journey (its URL carries a stage) restores it.
      initial = insideJourney && stored ? stored : createLaunchDraft();
    }
    initial = withCurrentStage(initial);
    setResumeChoice(null);
    writeLaunchDraft(initial, ownerId);
    setDraft(initial);
    // One task later so that on a hard load Next has patched history first;
    // an unpatched replaceState would drop the router's own entry state.
    const timer = window.setTimeout(() => writeStageHistory(initial.stage, "replace"), 0);
    return () => window.clearTimeout(timer);
  }, [catalogCertifier, fromLiteParam, legacyHermesLane, linkedLiteHandoff, linkedTemplate, liteHandoffResult, ownerId, preparedCanaryAvailable, requestedProfileParam, inferenceParam, returningDraftId, selfHosted, startParam, targetValuesKey, templateParam, templateResult]);

  // Following a plain Launch link while already inside the journey drops the
  // stage from the URL; that is a new start, so Choose opens with nothing picked.
  const stageParam = searchParams?.get("stage") ?? null;
  const previousStageParam = useRef<string | null>(null);
  useEffect(() => {
    const previous = previousStageParam.current;
    previousStageParam.current = stageParam;
    if (previous === null || stageParam !== null) return;
    if (requestedProfileParam || startParam === "1" || returningDraftId || fromLiteParam) return;
    setDraft(current => {
      if (!current || current.stage === "launch" || current.stage === "choose") return current;
      return createLaunchDraft();
    });
  }, [stageParam, requestedProfileParam, startParam, returningDraftId, fromLiteParam]);

  useEffect(() => {
    let active = true;
    // Hermes agents live in their own list; their names count too, so a new
    // "Hermes 1" is never a second one.
    const hermesNames = fetch("/api/instances?summary=true", { cache: "no-store", credentials: "same-origin" })
      .then(response => response.json())
      .then((body: { data?: unknown }) => Array.isArray(body?.data)
        ? body.data.map(row => (row as { name?: unknown })?.name).filter((name): name is string => typeof name === "string")
        : [])
      .catch(() => [] as string[]);
    void Promise.all([listAgentsResult(), hermesNames]).then(([{ agents }, hermes]) => {
      if (active) setExistingNames([...agents.map(agent => agent.name).filter((name): name is string => typeof name === "string"), ...hermes]);
    });
    return () => { active = false; };
  }, []);

  // A default name chosen before the owner's names loaded is renumbered once
  // they do ("Codex 2" when "Codex 1" exists), unless the owner changed it.
  useEffect(() => {
    const auto = autoNameRef.current;
    if (!existingNames || !auto || !draft?.profileId) return;
    if (draft.launchRequestId !== auto.launchRequestId || draft.name !== auto.name) return;
    if (draft.stage === "launch") return;
    const name = defaultLaunchName(draft.profileId, existingNames);
    autoNameRef.current = null;
    if (name === draft.name) return;
    setDraft(current => current?.launchRequestId === auto.launchRequestId && current.name === auto.name
      ? { ...current, name }
      : current);
  }, [draft, existingNames]);

  // `about=` opens a catalog page directly (links from elsewhere in the app),
  // and a reload keeps the page its history entry names.
  const aboutParam = searchParams?.get("about") ?? null;
  useEffect(() => {
    if (!catalogOn) return;
    const syncAbout = () => setAboutId(historyAbout());
    setAboutId(historyAbout() ?? (isLaunchProfileId(aboutParam) ? aboutParam : null));
    window.addEventListener("popstate", syncAbout);
    return () => window.removeEventListener("popstate", syncAbout);
  }, [catalogOn, aboutParam]);

  // The catalog lists what more people use first. The order is shared across
  // the hosted service, so a self-hosted deployment keeps the fixed order.
  useEffect(() => {
    if (!catalogOn || selfHosted) return;
    const controller = new AbortController();
    void fetchCatalogOrder(controller.signal).then(order => {
      if (!controller.signal.aborted) setUseOrder(order);
    });
    return () => controller.abort();
  }, [catalogOn, selfHosted]);

  useEffect(() => {
    const onPopState = () => {
      // The journey's own Back already moved the draft; its history pop only
      // catches the URL up. Applying it again could undo a step the owner
      // took before the pop landed (Back, then a tile, in quick succession).
      if (ownBackPendingRef.current) {
        ownBackPendingRef.current = catchUpHistory(shownStageRef.current);
        return;
      }
      const requested = currentHistoryEntry().stage;
      if (!requested) return;
      setDraft(current => {
        if (!current || current.stage === "launch") return current;
        const next = reachableStage(requested, current);
        if (next === current.stage) return current;
        return { ...current, stage: next, launchState: "idle", result: keptResult(current), error: null };
      });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    let active = true;
    fetchPlanStrict()
      .then(nextPlan => {
        if (!active) return;
        setPlan(nextPlan);
        setPlanChecked(true);
      })
      .catch(() => {
        if (!active) return;
        setPlan(null);
        setPlanChecked(true);
      });
    return () => { active = false; };
  }, [planCheckRevision]);

  // Hivra credits pay for models; the balance decides whether Hermes starts on
  // them and whether the credits choice can be picked at all.
  useEffect(() => {
    if (selfHosted) {
      setCreditsBalance({ state: "unknown" });
      return;
    }
    let active = true;
    setCreditsBalance({ state: "loading" });
    // The Venice promo endpoint records a /venice attribution cookie for this
    // account and grants a redeemed launch credit before the balance is read.
    // It answers at once when the promo is off; a failure never blocks Launch.
    void prepareVenicePromoForLaunch().then(() => requestManagedVeniceSummary()).then(result => {
      if (!active) return;
      setCreditsBalance(result.ok
        ? { state: "known", cardMicroUsd: result.summary.wallets.card.availableMicroUsd, hermesosMicroUsd: result.summary.wallets.hermesos.availableMicroUsd }
        : { state: "unknown" });
    }).catch(() => {
      if (active) setCreditsBalance({ state: "unknown" });
    });
    return () => { active = false; };
  }, [creditsRevision, selfHosted]);

  // Saved Vault keys, listed without the keys themselves. A launch sends one
  // only after the owner confirms it for that launch.
  useEffect(() => {
    let active = true;
    fetch("/api/vault", { cache: "no-store", credentials: "same-origin" })
      .then(response => response.json())
      .then((body: { success?: boolean; data?: unknown }) => {
        if (!active || body?.success !== true || !Array.isArray(body.data)) return;
        setSavedKeys(body.data.filter((key): key is SavedModelKey =>
          Boolean(key) && typeof key === "object"
          && typeof (key as SavedModelKey).id === "string"
          && typeof (key as SavedModelKey).provider === "string"));
      })
      .catch(() => { /* No saved keys to offer; pasting still works. */ });
    return () => { active = false; };
  }, []);

  // Best-effort check for account Shared Memory opt-in (agents only, never bare computers).
  const isAgentLaunch = draft?.resourceKind === "agent";
  useEffect(() => {
    if (!isAgentLaunch) return;
    let active = true;
    fetch("/api/account/shared-memory", { cache: "no-store", credentials: "same-origin" })
      .then(response => (response.ok ? response.json() : null))
      .then((body: {
        success?: boolean;
        data?: {
          enabled?: boolean;
          optedIn?: boolean;
          config?: { autoJoinPersonalDefault?: boolean } | null;
        };
      } | null) => {
        if (!active) return;
        const featureEnabled = body?.success === true && body.data?.enabled === true;
        const autoJoin = Boolean(
          featureEnabled
            && body?.data?.optedIn === true
            && body?.data?.config?.autoJoinPersonalDefault === true,
        );
        if (autoJoin) {
          setSharedMemoryAutoJoin(true);
          setSharedMemoryCanOptIn(false);
        } else if (featureEnabled && body?.data?.optedIn === false) {
          setSharedMemoryCanOptIn(true);
        }
      })
      .catch(() => { /* Silent if offline or unmocked. */ });
    return () => { active = false; };
  }, [isAgentLaunch]);

  const handleInlineSharedMemoryOptIn = async () => {
    setSharedMemoryOptingIn(true);
    setSharedMemoryOptInError(null);
    try {
      const response = await fetch("/api/account/shared-memory", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ action: "opt_in", autoJoinPersonalDefault: true }),
      });
      const body = await response.json().catch(() => null) as { success?: boolean; error?: string } | null;
      if (!response.ok || !body?.success) {
        setSharedMemoryOptInError(body?.error || "Could not enable Shared Memory.");
        return;
      }
      setSharedMemoryCanOptIn(false);
      setSharedMemoryAutoJoin(true);
      setSharedMemoryEnabled(true);
    } catch {
      setSharedMemoryOptInError("Could not enable Shared Memory.");
    } finally {
      setSharedMemoryOptingIn(false);
    }
  };

  // Until the owner chooses, every agent that can use Hivra credits (Venice)
  // starts on them, even at $0, where the choice offers to add credit. An
  // agent signs in inside itself only where credits aren't offered.
  const defaultSelfManaged = destination.mode === "self-managed";
  const defaultProviderComputer = defaultSelfManaged && isWholeProviderComputer(destination.selectedTarget);
  const defaultTarget = destination.selectedTarget;
  const modelDefaultContext = (profileId: LaunchProfileId | null) => ({
    selfHosted,
    providerComputer: defaultProviderComputer,
    selfManaged: defaultSelfManaged,
    modelSettingsSupported: !defaultSelfManaged
      || targetSupportsLaunchModelSettings(defaultTarget, profileId ? PROFILE_DETAILS[profileId].runtimeId : undefined),
  });
  useLayoutEffect(() => {
    const context = modelDefaultContext(draft?.profileId ?? null);
    if (!draft || withModelAccessDefault(draft, context) === draft) return;
    setDraft(current => current ? withModelAccessDefault(current, modelDefaultContext(current.profileId)) : current);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- modelDefaultContext only reads the values listed here.
  }, [draft, selfHosted, defaultSelfManaged, defaultProviderComputer, defaultTarget]);

  // Until the owner chooses, a browser follows the plan on Hivra Cloud
  // and the selected host's measured capacity on their own infrastructure.
  // It is re-evaluated on every draft change as well as destination changes,
  // so a size the owner raises past the browser floor turns the default on at
  // once, in view, and no later unrelated re-run (a reload, a host refresh, a
  // retried review) can flip a choice the owner was never shown. A submitted
  // launch never changes. Applied before paint so a stale default is never
  // shown or submitted.
  const destinationMode = destination.mode;
  const destinationLoading = destination.loading;
  const selectedTarget = destination.selectedTarget;
  const draftProfileId = draft?.profileId ?? null;
  const browserDefault = draftProfileId && profileHasBrowser(draftProfileId)
    ? recommendedBrowser(draftProfileId, destinationMode, selectedTarget, plan)
    : null;
  useLayoutEffect(() => {
    const context: BrowserDefaultContext = {
      restoredFor: restoredDestinationFor,
      browserDefault,
      mode: destinationMode,
      selectedTarget,
      plan,
    };
    // Most draft edits (a name, a stage) leave the default as it is; skip the
    // state update for those.
    if (!draft || withBrowserDefault(draft, context) === draft) return;
    setDraft(current => current ? withBrowserDefault(current, context) : current);
  }, [browserDefault, destinationMode, draft, plan, restoredDestinationFor, selectedTarget]);

  // The same for every other profile's size: Hivra's own pick follows the
  // plan and the selected host whenever either changes, including a plan
  // that resolves after a draft is restored (back from an upgrade) or before.
  useLayoutEffect(() => {
    const context = { restoredFor: restoredDestinationFor, mode: destinationMode, selectedTarget, plan, loading: destinationLoading };
    if (!draft || withRecommendedSize(draft, context) === draft) return;
    setDraft(current => current ? withRecommendedSize(current, context) : current);
  }, [destinationLoading, destinationMode, draft, plan, restoredDestinationFor, selectedTarget]);

  useLayoutEffect(() => {
    shownStageRef.current = draft?.stage ?? null;
  }, [draft?.stage]);

  useEffect(() => {
    if (draft) writeLaunchDraft(draft, storageOwner);
  }, [draft, storageOwner]);

  // A layout effect, like the browser default that waits on it: the saved
  // destination and its browser default both land before paint, so a host
  // that finishes loading never paints a frame without its default applied.
  useLayoutEffect(() => {
    if (!draft || destination.loading || restoredDestinationFor === draft.launchRequestId) return;
    setRestoredDestinationFor(draft.launchRequestId);
    if (handoff) return;
    if (draft.capacity.mode === "self-managed" && draft.capacity.targetId) {
      // Restore the selected authority even if the target disappeared. The
      // destination hook retains the stale ID and returns no deployment so the
      // launch blocks instead of falling back to Hivra Cloud.
      destination.setSelectedTargetId(draft.capacity.targetId);
      const savedTarget = destination.readyTargets.find(target => target.id === draft.capacity.targetId);
      if (savedTarget) {
        destination.setSelectedTargetId(savedTarget.id);
      }
    }
  }, [destination, draft, handoff, restoredDestinationFor]);

  useEffect(() => {
    if (draft?.launchState !== "accepted" || !draft.result) return;
    // Agents stay here to show when they can answer (Start chatting).
    if (!opensOnAcceptanceFor(draft)) return;
    const href = launchResultHref(draft, draft.result.id);
    clearLaunchDraft(storageOwner);
    router.push(href);
  }, [draft, router, storageOwner]);

  // A pasted key belongs to the launch it was typed for.
  const draftRequestId = draft?.launchRequestId ?? null;
  const currentPastedKey = pastedKey && pastedKey.launchRequestId === draftRequestId ? pastedKey.value : "";
  const setCurrentPastedKey = (value: string) => {
    if (!draftRequestId) return;
    setPastedKey(value ? { launchRequestId: draftRequestId, value } : null);
  };

  const recheckPlan = () => {
    setPlanChecked(false);
    setPlanCheckRevision(value => value + 1);
  };

  // A paid plan holds the account without granting anything: billing said
  // so. Hivra Cloud waits until it is settled in Billing; the owner's servers
  // don't.
  const planHold: PlanHold | null = selfHosted || !planChecked || !plan ? null
    : plan.onHold ? { reason: plan.onHold.reason, planName: plan.onHold.name }
      : null;
  const billingSettleHref = (launchRequestId: string) =>
    `/dashboard/billing?tab=overview&returnTo=${encodeURIComponent(launchReturnPath(launchRequestId))}`;

  // Back from an upgrade: say what the plan is now, from the plan itself,
  // never from the URL that brought the owner here. The URL only names the
  // plan the owner moved to, so a plan that hasn't caught up says so.
  const activePlanMessage = (): string => {
    const active = `${plan?.name ?? "Your plan"} is active.`;
    if (!draft || draft.stage === "choose") return `${active} Choose what to launch.`;
    return draft.profileId && draft.launchRequestId === returningDraftId
      ? `${active} Continue your ${PROFILE_DETAILS[draft.profileId].name} launch.`
      : active;
  };
  const upgradeTarget = upgradeReturn?.target ?? null;
  // A plan check that failed is reported where it matters (the Choose banner
  // and the Hivra Cloud blocker); it says nothing about the upgrade.
  const upgradeNotice = upgradeReturn && planChecked && plan && !selfHosted ? (
    upgradeObserved(plan, upgradeTarget) ? (
      <div className={styles.notice} role="status">
        <Check size={16} aria-hidden />
        <span>{activePlanMessage()}</span>
      </div>
    ) : (
      <div className={styles.blocker} role="status">
        <AlertTriangle size={16} aria-hidden />
        <span><strong>{upgradeTarget
          ? `Your ${PLANS[upgradeTarget].name} plan isn't showing yet. It can take a moment after checkout. You're still on ${plan.name}.`
          : "Your new plan isn't showing yet. It can take a moment after checkout."}</strong>
          <span className={styles.blockerActions}><button type="button" onClick={recheckPlan}>Check again</button></span>
        </span>
      </div>
    )
  ) : null;

  if (resumeChoice) {
    const saved = resumeChoice.stored;
    const savedProfile = PROFILE_DETAILS[saved.profileId!];
    const freshProfile = resumeChoice.fresh.profileId ? PROFILE_DETAILS[resumeChoice.fresh.profileId] : null;
    const notes = unfinishedLaunchNotes(saved);
    const keep = (kept: LaunchDraft) => {
      const next = withCurrentStage(kept);
      setResumeChoice(null);
      writeLaunchDraft(next, storageOwner);
      setRestoredDestinationFor(null);
      setDraft(next);
      writeStageHistory(next.stage, "replace");
    };
    return (
      <main ref={journeyRef} className={styles.page} data-stage="resume" data-testid="launch-journey">
        <header className={styles.header}>
          {/* A desktop app's toolbar already names Launch. */}
          <span className={styles.brand} data-web-chrome>Launch</span>
          <Stepper current={0} />
        </header>
        <section className={styles.stage} aria-labelledby="launch-resume-heading">
          <div className={styles.stageIntro}>
            <span className={styles.eyebrow}>Unfinished launch</span>
            <h1 id="launch-resume-heading">Continue your {savedProfile.name} launch, or start a new one?</h1>
            <p>{notes.summary}</p>
            {notes.download ? <p>{notes.download}</p> : null}
          </div>
          {notes.partialId ? (
            <div className={styles.blocker}>
              <AlertTriangle size={16} aria-hidden />
              <span><strong>Starting a new launch doesn&apos;t delete what was created.</strong>
                <span className={styles.blockerActions}>
                  <Link href={`/dashboard/agent/${encodeURIComponent(notes.partialId)}?tab=manage&section=advanced#danger`}>Open it to delete</Link>
                </span>
              </span>
            </div>
          ) : null}
          <div className={styles.resumeActions}>
            <button type="button" className={styles.primaryAction} data-testid="launch-primary-action" onClick={() => keep(saved)}>
              Continue {savedProfile.name} launch <ArrowRight size={15} aria-hidden />
            </button>
            <button type="button" className={styles.secondaryAction} onClick={() => keep(resumeChoice.fresh)}>
              {freshProfile ? `Start a new ${freshProfile.name} launch` : "Start a new launch"}
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (!draft) return <LoadingDraft />;

  const currentProfile = draft.profileId ? PROFILE_DETAILS[draft.profileId] : null;
  const preparedCanaryProfile = draft.profileId === "omarchy";
  const managedEntitlementRequired = currentProfile?.managedCapacity === "entitlement-required";
  const gvisorComputer = draft.profileId === "linux-terminal" || draft.profileId === "claude-code-sandbox";
  const managedGvisorAvailable = draft.profileId === "linux-terminal" && managedLinuxSandboxEligible;
  const selfManagedOnly = currentProfile?.managedCapacity === "self-managed-only" && !managedGvisorAvailable;
  // The profile always keeps its size and never uses more (its launch sends
  // no maxima): gVisor sandboxes, and the agents whose setup never did.
  const pinnedSize = currentProfile?.sizing === "pinned";
  const hasBrowser = profileHasBrowser(draft.profileId);
  const browserOn = hasBrowser && draft.browser;
  const poolExempt = isPoolExempt(draft.profileId);
  const fitSubject = draft.profileId ? launchProfileFitSubject(draft.profileId, { managedLinuxSandboxEligible }) : null;
  const hermes = draft.profileId === "hermes";
  const resourceFloor = draft.profileId ? launchResourcePolicy(draft.profileId, { browser: draft.browser }).floor : null;
  const targetCapacity = measuredTargetCapacity(destination.selectedTarget);
  const wholeProviderComputer = destination.mode === "self-managed" && isWholeProviderComputer(destination.selectedTarget);
  // A provider VM is exclusive, not a requested slice of its free memory.
  // Match the runtime headroom check; the server still re-inspects at launch.
  const requiredCapacity = wholeProviderComputer && currentProfile
    ? providerComputerResourceFloor(currentProfile.runtimeId, browserOn)
    : draft.resources;
  const selectedTargetFits = Boolean(
    destination.deployment?.mode === "self-managed"
      && targetCapacity.cpu >= requiredCapacity.cpu
      && targetCapacity.ramGb >= requiredCapacity.ram,
  );
  // Every computer Hivra Cloud runs needs a paid plan. A Free account is refused
  // below whatever the agent, so this does not decide who needs one.
  // Hermes (and Omarchy) cannot run on a server you connected.
  const ownServerOk = fitSubject?.ownServer !== false;
  const compatibleOwnServerAvailable = ownServerOk && destination.readyTargets.length > 0;
  const managedPaidRequired = fitSubject !== null && fitSubject.hivraCloud === "plan" && fitSubject.minPlan !== "free";
  const atSlotLimit = Boolean(plan?.usage && plan.usage.agentCount >= plan.maxAgents);
  const managedFits = planCanFit(plan, draft.resources, poolExempt);
  const managedPlanAllowed = !managedPaidRequired || isPaidPlan(plan);
  // Resources after a browser change, sized against the chosen destination.
  const holdsHere = (resources: LaunchDraft["resources"]) => destinationHolds(destination.mode, destination.selectedTarget, plan, resources, poolExempt);
  const resourcesWithBrowser = (browser: boolean): LaunchDraft["resources"] => {
    if (!draft.profileId || !hasBrowser) return draft.resources;
    const profileId = draft.profileId;
    const raisedFrom = draft.browserRaisedFrom;
    // Turning off a browser the owner turned on undoes the raise it made, as
    // long as the owner has not changed the size since.
    if (!browser && raisedFrom && sameResources(draft.resources, resourcesForBrowser(profileId, raisedFrom, true, plan, holdsHere))) {
      return raisedFrom;
    }
    return resourcesForBrowser(profileId, draft.resources, browser, plan, holdsHere);
  };
  const sizeWithoutBrowser = wholeProviderComputer && currentProfile
    ? providerComputerResourceFloor(currentProfile.runtimeId, false)
    : resourcesWithBrowser(false);
  const targetFitsWithoutBrowser = destination.deployment?.mode === "self-managed"
    && targetCapacity.cpu >= sizeWithoutBrowser.cpu
    && targetCapacity.ramGb >= sizeWithoutBrowser.ram;
  const capacitySetupHref = capacitySetupHrefFor(draft.profileId);
  // What one launch may use here: the plan on Hivra Cloud, the selected
  // host's measured capacity on the owner's own.
  const sizeLimits = destinationSizeLimits(destination.mode, destination.selectedTarget, plan);
  const reservedCpuLimit = sizeLimits.reservedCpu;
  const reservedRamLimit = sizeLimits.reservedRam;
  const maximumCpuLimit = sizeLimits.maximumCpu;
  const maximumRamLimit = sizeLimits.maximumRam;
  const substrate = gvisorComputer && destination.mode === "hivra-managed"
    ? "managed-gvisor" as const
    : launchSubstrate(destination.mode, destination.selectedTarget);
  // Small / Medium / Large as they run here: a preset whose reservation fits
  // stays available with its maximum brought down to what each one may reach.
  const presetOptions = draft.profileId && currentProfile
    ? fitSizePresets(sizePresets(draft.profileId, { browser: browserOn }), sizeLimits, currentProfile)
    : [];
  const currentPreset = matchingSizePreset(draft.resources, presetOptions);
  const currentSizeLabel = sizeLabel(draft.resources, presetOptions);
  const currentFittedPreset = presetOptions.find(preset => preset.id === currentPreset?.id) ?? null;
  const sizeFitsHere = sizeWithinLimits(draft.resources, sizeLimits);
  // Offered in a size blocker: one click to a preset that runs here.
  const fittingPreset = !sizeFitsHere && !wholeProviderComputer ? fittingPresetFor(presetOptions, draft.resources) : null;
  const nameProblem = draft.profileId ? launchNameProblem(draft.profileId, draft.name) : null;
  // The plan an upgrade blocker offers: the cheapest one this launch can go
  // ahead on afterwards. Hivra's own size is fitted again to the new plan, so
  // it offers the plan the Choose badge named; the owner's size is kept.
  const upgradeSize = upgradeRequestSize(draft.resources);
  const upgrade = currentProfile && plan?.usage ? cheapestPlanForSize({
    ...upgradeSize,
    // Browser automation is never part of a Free plan on Hivra Cloud.
    minPlan: browserOn ? "pro" : fitSubject?.minPlan ?? "free",
    poolExempt,
  }, plan) : null;
  const upgradeHref = `/dashboard/billing?from=launch&returnTo=${encodeURIComponent(launchReturnPath(draft.launchRequestId))}`;

  let capacityBlocker: string | null = null;
  // The real next steps a managed blocker can offer.
  let blockerRemedy: "check-plan" | "managed-plan" | "settle-plan" | null = null;
  // Which paywall a managed-plan blocker is, for the upgrade funnel.
  let paywall: "paid_profile" | "agent_limit" | "capacity" | "browser" | null = null;
  let offerBrowserOff = false;
  // A size blocker can offer the preset that runs here instead.
  let offerFittingPreset = false;
  const selectedWindowsImage = windowsImages.find(image => image.volume === draft.windowsIsoVolume
    && image.sizeBytes === draft.windowsIsoEvidence?.sizeBytes
    && image.modifiedAtSeconds === draft.windowsIsoEvidence?.modifiedAtSeconds
    && image.fileIdentitySha256 === draft.windowsIsoEvidence?.fileIdentitySha256
    && image.source === draft.windowsIsoSource);
  if (digitalOceanLane) {
    // A DigitalOcean sandbox needs neither a Hivra plan nor a host: only a
    // ready team that runs this agent, and DigitalOcean not blocking it.
    capacityBlocker = !digitalOceanHarness
      ? `${currentProfile?.name ?? "This launch"} can't run on DigitalOcean. Choose where it runs again.`
      : digitalOceanTeams.state === "loading"
        ? "Checking your DigitalOcean team…"
        : !digitalOceanTarget
          ? `That DigitalOcean team isn't ready for ${currentProfile?.name ?? "this agent"}. Choose where it runs again.`
          : digitalOceanBalanceProblem(digitalOceanBalance.balance);
  }
  else if (destination.loading) capacityBlocker = "Checking compatible capacity…";
  else if (draft.profileId === "claude-code-sandbox" && (!claudeSandboxTargetId || !destination.deployment)) capacityBlocker = "The Claude Code sandbox pilot host is unavailable.";
  else if (gvisorComputer && !managedGvisorAvailable && (destination.mode !== "self-managed" || !destination.deployment)) capacityBlocker = "Linux Sandbox needs a server you've connected, and none is ready for it yet.";
  else if (preparedCanaryProfile && destination.mode !== "hivra-managed") capacityBlocker = "Omarchy runs on Hivra Cloud only.";
  else if (destination.mode === "self-managed" && !destination.deployment) {
    const agentName = currentProfile?.name ?? "this agent";
    capacityBlocker = destination.incompatibleReadyTargetCount > 0
      ? `None of your connected servers can run ${agentName}. ${ownServerNeeds(draft.profileId)}`
      : "No compatible capacity is ready for this profile.";
  }
  else if (destination.mode === "self-managed" && !selectedTargetFits) {
    // A size the owner chose is never lowered for them, so say how to get out
    // when a smaller size would fit this host.
    const smallerSizeFits = !wholeProviderComputer && resourceFloor !== null
      && targetCapacity.cpu >= resourceFloor.cpu
      && targetCapacity.ramGb >= resourceFloor.ram;
    capacityBlocker = smallerSizeFits
      ? "The selected host does not have enough measured capacity for this size. Choose a smaller size, or choose another host."
      : "The selected host does not have enough measured capacity for this size.";
    offerBrowserOff = browserOn && targetFitsWithoutBrowser;
    offerFittingPreset = true;
  }
  else if (destination.mode === "hivra-managed" && managedEntitlementRequired) capacityBlocker = "Hivra Cloud isn't available for Windows. Choose a server you connected.";
  else if (draft.profileId === "windows" && windowsImagesLoading) capacityBlocker = "Checking the Windows ISOs on this server…";
  else if (draft.profileId === "windows" && windowsImagesError) capacityBlocker = windowsImagesError;
  else if (draft.profileId === "windows" && windowsImages.length === 0) capacityBlocker = "Choose an ISO already on this host, or download one directly from Microsoft to this host.";
  else if (draft.profileId === "windows" && !draft.windowsIsoVolume) capacityBlocker = "Choose the Windows ISO to attach.";
  else if (draft.profileId === "windows" && (!draft.windowsIsoEvidence || !selectedWindowsImage)) capacityBlocker = "Refresh and choose the exact host-observed Windows ISO again.";
  else if (draft.profileId === "windows" && !draft.windowsRightsAttested) capacityBlocker = "Confirm your Windows installation and use rights before review.";
  else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && !planChecked) capacityBlocker = "Checking your managed plan…";
  else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && planHold) {
    // Nothing else can open Hivra Cloud until the plan is settled: not Free,
    // not a smaller size, not turning the browser off.
    capacityBlocker = planHoldMessage(planHold, currentProfile?.name ?? null);
    blockerRemedy = "settle-plan";
  }
  else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && !plan?.usage) {
    capacityBlocker = "Managed capacity could not be verified.";
    blockerRemedy = "check-plan";
  } else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && !isPaidPlan(plan)) {
    // A Free account is the platform, not a computer: it works with the
    // owner's own computer. Hivra-hosted compute is bought.
    capacityBlocker = ownServerOk
      ? compatibleOwnServerAvailable
        ? `${currentProfile?.name ?? "This launch"} on Hivra Cloud needs a paid plan. A compatible server is already connected; choose it to check capacity, or choose a plan.`
        : `${currentProfile?.name ?? "This launch"} on Hivra Cloud needs a paid plan. Your free account works with your own server: connect one, or choose a plan. ${ownServerNeeds(draft.profileId)}`
      : `${currentProfile?.name ?? "This launch"} runs on Hivra Cloud only, and that needs a paid plan. Choose a plan to launch it.`;
    blockerRemedy = "managed-plan";
    paywall = "paid_profile";
  } else if (destination.mode === "hivra-managed" && !managedPlanAllowed) {
    capacityBlocker = ownServerOk
      ? `${currentProfile?.name ?? "This launch"} needs a paid plan on Hivra Cloud, or a server you connected.`
      : `${currentProfile?.name ?? "This launch"} runs on Hivra Cloud only, and that needs a paid plan.`;
    blockerRemedy = "managed-plan";
    paywall = "paid_profile";
  } else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && atSlotLimit) {
    capacityBlocker = "Your current plan has no open agent slots.";
    blockerRemedy = "managed-plan";
    paywall = "agent_limit";
  } else if (destination.mode === "hivra-managed" && !preparedCanaryProfile && !managedFits && plan?.usage) {
    capacityBlocker = managedCapacityShortfall(
      browserOn ? `${currentProfile?.name ?? "This launch"} with a browser` : currentProfile?.name ?? "This launch",
      draft.resourceKind ?? "agent",
      draft.resources,
      { ...plan, usage: plan.usage },
    );
    blockerRemedy = "managed-plan";
    paywall = "capacity";
    offerBrowserOff = browserOn && planCanFit(plan, resourcesWithBrowser(false), poolExempt);
    offerFittingPreset = true;
  }
  const recordUpgradeClick = (via: "plan_blocker") => {
    captureLaunchEvent("upgrade_clicked", {
      ...launchEventContext(draft),
      via,
      paywall,
      from_plan: plan?.needsActivation ? null : plan?.key ?? null,
      to_plan: upgrade?.key ?? null,
    });
  };
  // The upgrade funnel's paywall moments, recorded once per launch when the
  // blocker is first on screen. A Free account out of agent slots is also
  // the free-limit moment the welcome flow reported.
  const paywallMoments = paywall && draft.stage === "review" && !destination.loading ? (
    <>
      <FunnelMoment
        momentKey={`paywall:${draft.launchRequestId}:${paywall}`}
        event="paywall_viewed"
        properties={{ ...launchEventContext(draft), paywall, from_plan: plan?.needsActivation ? null : plan?.key ?? null, to_plan: upgrade?.key ?? null }}
      />
    </>
  ) : null;

  // ── Model access ──
  // Codex on the owner's server takes a model key only when that server said
  // it can hold one safely.
  const modelSettingsSupported = destination.mode !== "self-managed"
    || targetSupportsLaunchModelSettings(destination.selectedTarget, currentProfile?.runtimeId);
  const modelAccessShown = hasModelAccess(draft.profileId);
  const modelOptions = draft.profileId && modelAccessShown ? modelAccessOptions(draft.profileId, {
    selfHosted,
    providerComputer: wholeProviderComputer,
    selfManaged: destination.mode === "self-managed",
    modelSettingsSupported,
    balance: creditsBalance,
  }) : [];
  const modelProblem = digitalOceanLane
    ? digitalOceanHarness ? digitalOceanModelProblem(digitalOceanHarness, draft.digitalOcean, currentPastedKey, savedKeys) : null
    : !draft.profileId || !modelAccessShown
    ? null
    : draft.modelAccess.mode === "credits" && creditsBalance.state === "loading"
      ? "Checking your Hivra credits…"
      : modelAccessProblem(draft.profileId, draft.modelAccess, {
        name: draft.name,
        pastedKey: currentPastedKey,
        savedKeys,
        options: modelOptions,
      });
  const keyProviders = draft.profileId ? apiKeyProviders(draft.profileId, savedKeys) : [];
  const digitalOceanSummary = digitalOceanLane && digitalOceanHarness
    ? digitalOceanModelSummary(digitalOceanHarness, draft.digitalOcean, savedKeys)
    : null;
  // Hermes' memory can use the owner's saved Honcho key. Like a model key, it
  // is sent to the agent's computer only when the owner ticks it for this
  // launch; Review says so.
  const hermesMemoryKey = hermes ? savedMemoryKey(savedKeys) : null;
  const resumeMode = launchResumeModeFor(draft);
  // A resend that needs the pasted key again (it isn't kept across a reload).
  // A DigitalOcean launch always sends a key: the confirmed saved one, or this.
  const resendNeedsKey = draft.launchState === "uncertain" && resumeMode === "resend" && !currentPastedKey.trim()
    && (digitalOceanLane
      ? !digitalOceanLaunchVaultKeyId(draft)
      : draft.modelAccess.mode === "api-key" && draft.modelAccess.keySource === "paste");

  const updateDraft = (change: Partial<LaunchDraft>) => setDraft(current => current ? { ...current, ...change } : current);
  const updateModelAccess = (change: Partial<LaunchModelAccess>) => setDraft(current => current
    ? { ...current, modelAccess: { ...current.modelAccess, ...change, source: "custom" } }
    : current);
  const chooseBrowser = (browser: boolean) => {
    const resources = resourcesWithBrowser(browser);
    const raised = browser && draft.resources.source === "custom" && !sameResources(resources, draft.resources);
    updateDraft({
      browser,
      browserSource: "custom",
      resources,
      browserRaisedFrom: raised ? draft.resources : null,
    });
  };
  // A forward step's own history entry. While a Back pop is in flight, that
  // pop pushes it when it lands instead: pushing mid-traversal would race it.
  const pushStage = (stage: HistoryStage) => {
    shownStageRef.current = stage;
    if (!ownBackPendingRef.current) writeStageHistory(stage, "push");
  };
  const chooseProfile = (profileId: LaunchProfileId) => {
    pushStage("review");
    // The same choice again keeps its draft: name, size, place and request.
    if (draft.profileId === profileId) {
      updateDraft({ stage: "review" });
      return;
    }
    const details = PROFILE_DETAILS[profileId];
    const fresh = createLaunchDraft();
    // Hermes and DeepSeek Harness run on Hivra Cloud only, whatever the last profile used.
    const mode = runsOnHivraCloudOnly(profileId) ? "hivra-managed" as const : destination.mode;
    const browser = profileHasBrowser(profileId)
      && (recommendedBrowser(profileId, mode, destination.selectedTarget, plan) ?? false);
    const carriedHandoff = draft.liteHandoff ?? null;
    const nameLimit = profileId === "hermes" ? HERMES_NAME_MAX_LENGTH : LAUNCH_NAME_MAX_LENGTH;
    const handoffName = details.resourceKind === "agent" && carriedHandoff
      ? carriedHandoff.name.slice(0, nameLimit).trimEnd() || null
      : null;
    const name = handoffName ?? defaultLaunchName(profileId, existingNames ?? []);
    autoNameRef.current = handoffName || existingNames ? null : { launchRequestId: fresh.launchRequestId, name };
    setWhereExpanded(false);
    setCustomizeOpen(false);
    setSharedMemoryEnabled(true);
    setSizeExpanded(false);
    // A DigitalOcean team stays chosen across agents it runs, and the team a
    // DigitalOcean card handed over is chosen for the first one.
    const keptTeam = digitalOceanTeamFor(profileId, draft.capacity.mode === "digitalocean"
      ? draft.capacity.targetId : handoff?.targetId ?? null);
    setDraft({
      ...fresh,
      capacity: keptTeam ? { mode: "digitalocean", targetId: keptTeam.id }
        : runsOnHivraCloudOnly(profileId) ? { mode: "hivra-managed", targetId: null } : freshDraftCapacity(destination.choice),
      digitalOcean: keptTeam ? draft.digitalOcean : fresh.digitalOcean,
      stage: "review",
      resourceKind: details.resourceKind,
      profileId,
      name,
      liteHandoff: carriedHandoff,
      browser,
      browserSource: "recommended",
      resources: profileHasBrowser(profileId)
        ? recommendedForPlan(profileId, plan, browser)
        : recommendedHere(profileId, mode, destination.selectedTarget, plan),
      modelAccess: {
        ...freshModelAccess(),
        mode: recommendedModelAccessMode(profileId, modelDefaultContext(profileId)),
      },
      windowsIsoVolume: null,
      windowsIsoEvidence: null,
      windowsIsoSource: "unknown",
      windowsIsoDownload: null,
      windowsRightsAttested: false,
    });
    setRestoredDestinationFor(null);
  };
  const chooseGitHubDeploy = (selection: {
    name: string;
    resources: { cpu: number; ram: number };
    githubDeploy: LaunchGitHubDeployDraft;
  }) => {
    pushStage("review");
    const details = PROFILE_DETAILS["github-app"];
    const fresh = createLaunchDraft();
    autoNameRef.current = null;
    setWhereExpanded(false);
    setCustomizeOpen(false);
    setSizeExpanded(false);
    setDraft({
      ...fresh,
      capacity: freshDraftCapacity(destination.choice),
      stage: "review",
      resourceKind: details.resourceKind,
      profileId: "github-app",
      name: selection.name.slice(0, LAUNCH_NAME_MAX_LENGTH),
      browser: false,
      browserSource: "recommended",
      resources: {
        cpu: selection.resources.cpu,
        ram: selection.resources.ram,
        maximumCpu: selection.resources.cpu,
        maximumRam: selection.resources.ram,
        source: "recommended",
      },
      modelAccess: { ...freshModelAccess(), mode: "native" },
      githubDeploy: selection.githubDeploy,
    });
    setRestoredDestinationFor(null);
  };
  const chooseDigitalOcean = (targetId: string) => {
    setWindowsDownloadTask(null);
    updateDraft({ capacity: { mode: "digitalocean", targetId } });
  };
  const updateDigitalOcean = (change: Partial<LaunchDraft["digitalOcean"]>) => {
    updateDraft({ digitalOcean: { ...draft.digitalOcean, ...change } });
  };
  const refreshPlaces = () => {
    destination.refresh();
    listManagedSessions()
      .then(result => setDigitalOceanTeams({ state: "ready", targets: result.targets }))
      .catch(() => undefined);
  };
  // A place the owner made ready in the capacity sheet is chosen for this
  // launch: a DigitalOcean team as itself, anything else as a server.
  const chooseCapacityTarget = async (targetId: string) => {
    setCapacitySheetOpen(false);
    setWhereExpanded(true);
    let teams = digitalOceanTeams.targets;
    try {
      teams = (await listManagedSessions()).targets;
      setDigitalOceanTeams({ state: "ready", targets: teams });
    } catch { /* keep the teams already read */ }
    if (teams.some(team => team.id === targetId)) chooseDigitalOcean(targetId);
    else chooseTarget(targetId);
    destination.refresh();
  };
  const closeCapacitySheet = () => {
    setCapacitySheetOpen(false);
    refreshPlaces();
  };
  const choosePreset = (preset: SizePreset) => {
    updateDraft({ resources: { ...preset.resources, source: "custom" } });
  };
  const chooseDestinationMode = (mode: "hivra-managed" | "self-managed") => {
    destination.setMode(mode);
    setWindowsDownloadTask(null);
    updateDraft({
      capacity: mode === "hivra-managed"
        ? { mode, targetId: null }
        : { mode, targetId: destination.selectedTarget?.id ?? destination.readyTargets[0]?.id ?? null },
      windowsIsoDownload: null,
    });
  };
  const chooseTarget = (targetId: string) => {
    destination.setSelectedTargetId(targetId);
    setWindowsDownloadTask(null);
    updateDraft({
      capacity: { mode: "self-managed", targetId },
      windowsIsoVolume: null,
      windowsIsoEvidence: null,
      windowsIsoSource: "unknown",
      windowsIsoDownload: null,
      windowsRightsAttested: false,
    });
  };
  const startWindowsDownload = async () => {
    const deployment = destination.deployment;
    if (deployment?.mode !== "self-managed" || !draft.windowsRightsAttested || !windowsDownloadStorage || !windowsDownloadUrl.trim()) return;
    setWindowsDownloadStarting(true);
    setWindowsImagesError(null);
    try {
      const response = await fetch("/api/hivra/windows/iso-downloads", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          connectionId: deployment.connectionId,
          targetId: deployment.targetId,
          expectedConnectionRevision: deployment.expectedConnectionRevision,
          source: windowsDownloadSource,
          storage: windowsDownloadStorage,
          directUrl: windowsDownloadUrl.trim(),
          rightsAttested: true,
          termsVersion: "windows-byo-iso-v1",
        }),
      });
      const payload = await response.json().catch(() => null) as {
        success?: boolean;
        error?: string;
        data?: { taskId: string; state: "queued"; filename: string; storage: string };
      } | null;
      if (!response.ok || payload?.success !== true || !payload.data) throw new Error(payload?.error || "The host could not start the ISO download.");
      setWindowsDownloadTask({ taskId: payload.data.taskId, state: payload.data.state, bytesDownloaded: 0, message: null });
      updateDraft({ windowsIsoDownload: {
        taskId: payload.data.taskId,
        connectionId: deployment.connectionId,
        targetId: deployment.targetId,
        expectedConnectionRevision: deployment.expectedConnectionRevision,
        source: windowsDownloadSource,
        storage: payload.data.storage,
        filename: payload.data.filename,
        state: payload.data.state,
      } });
      setWindowsDownloadUrl("");
    } catch (error) {
      setWindowsImagesError(error instanceof Error ? error.message : "The host could not start the ISO download.");
    } finally {
      setWindowsDownloadStarting(false);
    }
  };
  const goBack = () => {
    const previous = stepBack(draft.stage);
    updateDraft({ stage: previous, launchState: "idle", result: keptResult(draft), error: null });
    shownStageRef.current = previous;
    // A Back pop still in flight catches the history up when it lands.
    if (ownBackPendingRef.current) return;
    // Pop the entry this step pushed so the next system back keeps stepping
    // back; entries the journey did not push are rewritten in place.
    const entry = currentHistoryEntry();
    if (entry.pushed && entry.stage === draft.stage) {
      ownBackPendingRef.current = true;
      window.history.back();
    } else writeStageHistory(previous, "replace");
  };
  const startNew = () => {
    const next = createLaunchDraft();
    clearLaunchDraft(storageOwner);
    writeLaunchDraft(next, storageOwner);
    setRestoredDestinationFor(null);
    setSharedMemoryEnabled(true);
    setSizeExpanded(false);
    destination.setMode("hivra-managed");
    setDraft(next);
    setAboutId(null);
    setCatalogFilter(NO_CATALOG_FILTER);
    writeStageHistory(next.stage, "replace");
  };
  // A catalog page gets its own history entry on the Choose step, so Back
  // (the button or the system gesture) returns to the list.
  const openAbout = (profileId: LaunchProfileId) => {
    setAboutId(profileId);
    window.history.pushState(
      { [HISTORY_STAGE_KEY]: "choose", [HISTORY_PUSHED_KEY]: true, [HISTORY_ABOUT_KEY]: profileId },
      "",
      `${window.location.pathname}${window.location.search}${window.location.hash}`,
    );
  };
  const closeAbout = () => {
    setAboutId(null);
    if (historyAbout()) window.history.back();
  };
  const reviewFailedLaunch = () => {
    const nextIdentity = createLaunchDraft();
    setDraft({
      ...draft,
      launchRequestId: nextIdentity.launchRequestId,
      stage: "review",
      launchState: "idle",
      submittedDeployment: null,
      submittedAt: null,
      result: null,
      error: null,
      errorAction: null,
    });
  };

  const accept = (
    submitted: LaunchDraft,
    created: { id: string; name: string; status: string },
    outcome: "accepted" | "found_on_check",
  ) => {
    const context = {
      ...launchEventContext(submitted),
      deploymentMode: submitted.submittedDeployment?.mode ?? null,
    };
    captureLaunchEvent("launch_request_accepted", { ...context, agentId: created.id, acceptedStatus: created.status, outcome });
    // Hivra agents and computers report readiness from the server once they
    // answer. Hermes' instance lane has no such report, so its funnel step is
    // recorded here, when Hivra accepts the launch, as the welcome flow did.
    if (submitted.profileId === "hermes") {
      captureLaunchEvent("activation_instance_ready", {
        ...context,
        hasInstanceId: true,
        outcome: outcome === "accepted" ? "created_instance" : "recovered_existing_instance",
      });
    }
    const accepted = {
      ...submitted,
      stage: "launch" as const,
      launchState: "accepted" as const,
      result: { id: created.id, name: created.name, status: created.status },
      error: null,
      errorAction: null,
    };
    writeLaunchDraft(accepted, storageOwner);
    setDraft(accepted);
    // The launch has the key now; the page lets go of it.
    setPastedKey(null);
  };

  // What a launch that didn't go ahead tells the first-run funnel, in the
  // fields the welcome flow sent (stage, failureType, errorCategory,
  // errorMessage, recoverable). A lost answer is not a failure: nothing is
  // known yet, so it is reported as uncertain.
  const recordLaunchFailure = (submitting: LaunchDraft, context: Record<string, unknown>, error: unknown) => {
    const stage = launchFailureStage(submitting);
    if (error instanceof LaunchCorrectableError && error.code === "hosted_compute_requires_plan") {
      captureLaunchEvent("paywall_viewed", { ...context, paywall: "plan_required" });
      return;
    }
    if (error instanceof HivraLaunchCorrectableError) {
      if (error.code === "FREE_INSTANCE_LIMIT_REACHED") {
        const existing = error instanceof LaunchCorrectableError && error.action?.kind === "open" ? error.action.href : null;
        captureLaunchEvent("free_limit_hit", {
          ...context,
          limit_type: "agents",
          from_plan: "free",
          to_plan: "operator",
          has_existing_instance: Boolean(existing),
        });
      }
      captureLaunchEvent("activation_failed", {
        ...context,
        stage,
        failureType: error.code ?? "launch_needs_change",
        errorCategory: "needs_change",
        errorMessage: launchErrorMessage(error, [submitting.name]),
        status: error.status,
        recoverable: true,
      });
      return;
    }
    if (error instanceof HivraLaunchRejectedError) {
      captureLaunchEvent("activation_failed", {
        ...context,
        stage,
        failureType: "launch_rejected",
        errorCategory: "rejected",
        errorMessage: launchErrorMessage(error, [submitting.name]),
        status: error.status,
        serverFailureType: error.code ?? null,
        recoverable: true,
      });
      return;
    }
    captureLaunchEvent("launch_outcome_uncertain", {
      ...context,
      stage,
      errorMessage: launchErrorMessage(error, [submitting.name]),
      resumeMode: submitting.profileId ? launchResumeModeFor(submitting) : null,
    });
  };

  const submit = async () => {
    const resumingUncertain = draft.launchState === "uncertain";
    const submissionDeployment = resumingUncertain
      ? draft.submittedDeployment
      : digitalOceanLane
        ? digitalOceanTarget ? { mode: "digitalocean" as const, connectionId: digitalOceanTarget.connectionId, targetId: digitalOceanTarget.id } : null
        : destination.deployment;
    if (
      !submissionDeployment
      || !draft.profileId
      || (!resumingUncertain && (capacityBlocker || modelProblem))
      || draft.launchState === "submitting"
    ) return;
    const submitting = {
      ...draft,
      // The capacity the draft records is the destination the owner is
      // launching to. (A DigitalOcean team is its own choice; the host
      // destination only speaks for Hivra Cloud and the owner's servers.)
      capacity: resumingUncertain || digitalOceanLane ? draft.capacity
        : destination.mode === "hivra-managed"
          ? { mode: "hivra-managed" as const, targetId: null }
          : { mode: "self-managed" as const, targetId: destination.selectedTarget?.id ?? null },
      stage: "launch" as const,
      launchState: "submitting" as const,
      submittedDeployment: submissionDeployment,
      // A resumed launch keeps the moment its first request was sent.
      submittedAt: resumingUncertain && draft.submittedAt ? draft.submittedAt : new Date().toISOString(),
      result: null,
      error: null,
      errorAction: null,
    };
    writeLaunchDraft(submitting, storageOwner);
    setDraft(submitting);
    setObservation(null);
    setReconcileNote(null);
    const eventContext = { ...launchEventContext(submitting), deploymentMode: submissionDeployment.mode };
    captureLaunchEvent("activation_instance_requested", { ...eventContext, resumed: resumingUncertain });
    // A pasted key the owner saved is referred to from then on, so a resumed
    // or corrected launch never needs it typed again.
    let savedKeyId: string | null = null;
    const withSavedKey = <T extends LaunchDraft>(next: T): T => !savedKeyId ? next
      : next.capacity.mode === "digitalocean"
        ? { ...next, digitalOcean: { ...next.digitalOcean, keySource: "saved", vaultKeyId: savedKeyId, sendSavedKey: true, saveKey: false } }
        : { ...next, modelAccess: { ...next.modelAccess, keySource: "saved", vaultKeyId: savedKeyId, sendSavedKey: true } };
    try {
      const created = await submitLaunchDraft(submitting, submissionDeployment, {
        apiKey: currentPastedKey,
        savedKeys,
        balance: creditsBalance,
        onObserved: setObservation,
        resumingUncertain,
        digitalOceanTarget,
        selfManagedTarget: destination.selectedTarget,
        ...(submitting.resourceKind === "agent" &&
        isSharedMemoryCompatibleType(submitting.profileId) &&
        sharedMemoryAutoJoin &&
        !sharedMemoryEnabled
          ? { sharedMemoryOptOut: true }
          : {}),
        onKeySaved: (vaultKeyId, saved) => {
          savedKeyId = vaultKeyId;
          setSavedKeys(keys => [...keys.filter(key => key.provider !== saved.provider), saved]);
        },
      });
      accept(withSavedKey(submitting), created, "accepted");
    } catch (error) {
      recordLaunchFailure(submitting, eventContext, error);
      if (error instanceof HivraLaunchRejectedError) {
        const failed = withSavedKey({ ...submitting, launchState: "failed" as const, error: error.message });
        writeLaunchDraft(failed, storageOwner);
        setDraft(failed);
      } else if (error instanceof HivraLaunchCorrectableError) {
        const correctable = withSavedKey({
          ...submitting,
          stage: "review" as const,
          launchState: "idle" as const,
          submittedDeployment: null,
          submittedAt: null,
          result: error.computerId ? { id: error.computerId, name: submitting.name, status: "error" } : null,
          error: error.message,
          errorAction: error instanceof LaunchCorrectableError ? error.action : null,
        });
        writeLaunchDraft(correctable, storageOwner);
        setDraft(correctable);
      } else {
        const uncertain = withSavedKey({
          ...submitting,
          launchState: "uncertain" as const,
          error: error instanceof Error ? error.message : "The launch acknowledgement was lost.",
        });
        writeLaunchDraft(uncertain, storageOwner);
        setDraft(uncertain);
      }
    }
  };

  // A launch whose lane takes no receipt is only ever looked for again,
  // never resent: that can't start a second computer.
  const checkAgain = async () => {
    if (reconciling || draft.launchState !== "uncertain") return;
    setReconciling(true);
    setReconcileNote(null);
    try {
      const found = await reconcileLaunchDraft(draft);
      if (found) accept(draft, found, "found_on_check");
      else setReconcileNote(`Hivra can't see ${draft.name.trim()} yet. If you launched it a while ago and it still isn't here, start a new launch.`);
    } catch (error) {
      if (error instanceof HivraLaunchCorrectableError) {
        const correctable = {
          ...draft,
          stage: "review" as const,
          launchState: "idle" as const,
          submittedDeployment: null,
          submittedAt: null,
          result: error.computerId ? { id: error.computerId, name: draft.name, status: "error" } : null,
          error: error.message,
          errorAction: null,
        };
        writeLaunchDraft(correctable, storageOwner);
        setDraft(correctable);
      } else {
        setReconcileNote("Hivra couldn't check right now. Nothing new was started; try again in a moment.");
      }
    } finally {
      setReconciling(false);
    }
  };

  const presetOffer = offerFittingPreset ? fittingPreset : null;
  const blockerActions = offerBrowserOff || presetOffer || destination.mode === "self-managed" || blockerRemedy ? (
    <span className={styles.blockerActions}>
      {presetOffer ? (
        <button type="button" onClick={() => choosePreset(presetOffer)}>
          Use {presetOffer.label} ({formatLaunchSize(presetOffer.resources.cpu, presetOffer.resources.ram)})
        </button>
      ) : null}
      {offerBrowserOff ? <button type="button" onClick={() => chooseBrowser(false)}>Turn off the browser</button> : null}
      {destination.mode === "self-managed" ? <button type="button" onClick={() => setCapacitySheetOpen(true)}>Set up capacity</button>
        : blockerRemedy === "check-plan" ? <button type="button" onClick={recheckPlan}>Check again</button>
        : blockerRemedy === "managed-plan" ? <>
          <Link href={upgradeHref} onClick={() => recordUpgradeClick("plan_blocker")}>{upgrade ? `Upgrade to ${upgrade.name}` : "Review plans"}</Link>
          {ownServerOk ? compatibleOwnServerAvailable
            ? <button type="button" onClick={() => chooseDestinationMode("self-managed")}>Use connected server</button>
            : <button type="button" onClick={() => setCapacitySheetOpen(true)}>Set up your own capacity</button> : null}
        </> : blockerRemedy === "settle-plan" && planHold ? <>
          <Link href={billingSettleHref(draft.launchRequestId)}>{planHoldAction(planHold)}</Link>
          {ownServerOk ? compatibleOwnServerAvailable
            ? <button type="button" onClick={() => chooseDestinationMode("self-managed")}>Use connected server</button>
            : <button type="button" onClick={() => setCapacitySheetOpen(true)}>Set up your own capacity</button> : null}
        </> : null}
    </span>
  ) : null;

  const primary = (label: string, onClick: () => void, disabled = false) => (
    <button
      type="button"
      className={[styles.primaryAction, primaryHitstop.className].filter(Boolean).join(" ")}
      data-testid="launch-primary-action"
      data-hitstop={primaryHitstop.active ? "true" : undefined}
      onClick={() => {
        primaryHitstop.trigger();
        onClick();
      }}
      disabled={disabled}
    >
      {label} <ArrowRight size={15} aria-hidden />
    </button>
  );

  const footer = (action: React.ReactNode, back = draft.stage !== "choose") => (
    <footer className={styles.footer}>
      {back ? (
        <button type="button" className={styles.backAction} onClick={goBack}>
          <ArrowLeft size={14} aria-hidden /> Back
        </button>
      ) : <Link className={styles.backAction} href="/dashboard">Cancel</Link>}
      {action}
    </footer>
  );

  const fitEvidence: LaunchFitEvidence = {
    plan,
    planChecked,
    targets: destination.launchReadyTargets,
    targetsLoading: destination.loading,
    targetsError: Boolean(destination.error),
    selfHosted,
  };
  const renderTile = (tile: ChooseTile & { starter?: FirstRunAgent }) => {
    const subject = launchProfileFitSubject(tile.id, { managedLinuxSandboxEligible });
    const fit = launchFit(subject, fitEvidence);
    const starter = tile.starter;
    const Icon = tile.icon;
    const needsServer = SERVER_ONLY_TILES.has(tile.id)
      && subject.hivraCloud !== "plan"
      && !fitEvidence.targetsLoading && !fitEvidence.targetsError
      && !ownServerHolds(subject, fitEvidence.targets);
    const hostingScent = !starter ? tileHostingScent(subject, selfHosted) : null;
    const button = (
      <button
        key={tile.id}
        type="button"
        className={styles.tile}
        data-selected={draft.profileId === tile.id}
        onClick={() => (catalogOn && !starter ? openAbout(tile.id) : chooseProfile(tile.id))}
      >
        {Icon ? <Icon size={22} aria-hidden /> : <span className={styles.letterIcon} aria-hidden>O.</span>}
        <span className={styles.tileText}>
          <strong>{tile.name}</strong>
          {starter ? (
            <>
              <small className={styles.tileHint}>{starter.job}</small>
              <small>{starter.description}</small>
              {starter.hosting ? <small>{starter.hosting}</small> : null}
              {starter.id === "hermes" && fit?.tone === "fits" ? <small className={styles.tileHint}>Recommended for general work</small> : null}
            </>
          ) : (
            <>
              <small>{tileDescription(tile, managedLinuxSandboxEligible)}</small>
              {hostingScent ? <span className={styles.tileMeta}>{hostingScent}</span> : null}
            </>
          )}
        </span>
        {needsServer ? null : <FitBadge fit={fit} />}
      </button>
    );
    if (!needsServer) return button;
    return (
      <div key={tile.id} className={styles.tileWithNote}>
        {button}
        <p className={styles.tileNote}>
          Needs a server you&apos;ve connected. <Link href="/dashboard/infrastructure">Add a server</Link>
        </p>
      </div>
    );
  };
  const offeredAgents = offeredAgentTiles({ selfHosted, hermesProfile: legacyHermesLane ? "hermes" : HERMES_LAUNCH_PROFILE, catalogCertifier });
  if (claudeSandboxTargetId && !selfHosted) offeredAgents.splice(1, 0, CLAUDE_SANDBOX_TILE);
  const orderedByUse = catalogOn && useOrder.length > 0;
  const agentTiles = orderedByUse ? orderCatalogByUse(offeredAgents, useOrder) : offeredAgents;
  const catalogFiltered = catalogOn && isCatalogFiltered(effectiveCatalogFilter);
  const shownAgentTiles = catalogFiltered ? filterCatalog(agentTiles, effectiveCatalogFilter) : agentTiles;
  const starterTiles = !selfHosted && !catalogCertifier && !catalogFiltered && requestedKindParam === "agent"
    && startParam === "1" && !requestedProfileParam && !templateParam
    ? FIRST_RUN_AGENTS.flatMap(starter => {
      const tile = shownAgentTiles.find(item => PROFILE_DETAILS[item.id].runtimeId === starter.id);
      return tile ? [{ ...tile, starter }] : [];
    })
    : [];
  const otherAgentTiles = shownAgentTiles.filter(tile => !starterTiles.some(starter => starter.id === tile.id));
  const pagedOtherAgentTiles = catalogOn && otherAgentTiles.length > catalogVisibleLimit
    ? otherAgentTiles.slice(0, catalogVisibleLimit)
    : otherAgentTiles;
  const remainingOtherAgentTiles = otherAgentTiles.length - pagedOtherAgentTiles.length;
  const agentSection = shownAgentTiles.length === 0 ? null : (
    <section key="agents" className={styles.chooseSection} aria-labelledby="launch-agents-heading">
      <div className={styles.chooseHeading}>
        <h2 id="launch-agents-heading">An agent</h2>
        <p>An AI that works on its own computer.{orderedByUse && !starterTiles.length ? " The ones more people use come first." : ""}</p>
      </div>
      {starterTiles.length > 0 ? (
        <>
          <h3 className={styles.chooseSubheading}>Start with one of these agents</h3>
          <div className={`${styles.tileGrid} ${styles.starterGrid}`}>{starterTiles.map(renderTile)}</div>
          {otherAgentTiles.length > 0 ? <h3 className={styles.chooseSubheading}>More agents</h3> : null}
        </>
      ) : null}
      {pagedOtherAgentTiles.length > 0 ? <div className={styles.tileGrid}>{pagedOtherAgentTiles.map(renderTile)}</div> : null}
      {remainingOtherAgentTiles > 0 ? (
        <div style={{ marginTop: "1rem", display: "flex", justifyContent: "center" }}>
          <button
            type="button"
            className="action-button"
            onClick={() => setCatalogPagination((prev) => ({ key: catalogFilterKey, limit: (prev.key === catalogFilterKey ? prev.limit : 48) + 48 }))}
            style={{ padding: "10px 20px", fontSize: 12 }}
          >
            Show more ({remainingOtherAgentTiles} more)
          </button>
        </div>
      ) : null}
      {selfHosted || catalogFiltered ? null : <AttachEntryLink className={styles.attachEntry} />}
    </section>
  );
  // The prepared desktop computer is offered only where this deployment has a
  // slot it can claim: the claim route would answer 503 anywhere else.
  const computerTiles = preparedCanaryAvailable
    ? COMPUTER_TILES
    : COMPUTER_TILES.filter(tile => tile.id !== "omarchy");
  const shownComputerTiles = catalogFiltered ? filterCatalog(computerTiles, effectiveCatalogFilter) : computerTiles;
  const computerSection = shownComputerTiles.length === 0 ? null : (
    <section key="computers" className={styles.chooseSection} aria-labelledby="launch-computers-heading">
      <div className={styles.chooseHeading}>
        <h2 id="launch-computers-heading">A computer</h2>
        <p>A machine you use yourself. It runs on its own, without an agent.</p>
      </div>
      <div className={styles.tileGrid}>{shownComputerTiles.map(renderTile)}</div>
    </section>
  );
  // The catalog page on screen: only for a tile this page offers.
  const aboutTile = catalogOn && aboutId
    ? [...agentTiles, ...computerTiles].find(tile => tile.id === aboutId) ?? null
    : null;

  const selfHostedTargetLabel = "Connected host";
  const whereForcedOpen = draft.profileId === "windows"
    || (digitalOceanLane && !digitalOceanTarget && digitalOceanTeams.state !== "loading")
    || (destination.mode === "self-managed" && !destination.loading && !destination.selectedTarget)
    || (destination.mode === "self-managed" && Boolean(destination.error));
  const whereOpen = whereForcedOpen || whereExpanded;
  const whereTitle = digitalOceanLane
    ? digitalOceanTarget ? `DigitalOcean · ${digitalOceanTarget.displayName}` : "DigitalOcean team unavailable"
    : destination.mode === "hivra-managed" && !selfHosted
    ? "Hivra Cloud"
    : destination.selectedTarget?.displayName
      ?? (destination.loading ? "Checking your servers…" : "No server selected");
  const whereDetail = digitalOceanLane
    ? "A sandbox on your own DigitalOcean team. DigitalOcean bills it."
    : destination.mode === "hivra-managed" && !selfHosted
    ? plan?.onHold ? `${plan.onHold.name} plan · on hold`
      : plan ? isPaidPlan(plan) ? `${plan.name} plan` : "Free account · needs a paid plan" : null
    : destination.selectedTarget ? (selfHosted ? selfHostedTargetLabel : ownCapacityLabel(substrate)) : null;
  const sizeSummary = currentProfile?.sizing === "fixed"
    ? `${draft.resources.cpu} CPU / ${draft.resources.ram} GB · fixed size`
    : gvisorComputer
      ? `${currentSizeLabel} · ${draft.resources.cpu} CPU / ${draft.resources.ram} GB enforced limit`
      : pinnedSize
        ? `${currentSizeLabel} · ${draft.resources.cpu} CPU / ${draft.resources.ram} GB`
        : `${currentSizeLabel} · ${draft.resources.cpu} CPU / ${draft.resources.ram} GB reserved · up to ${draft.resources.maximumCpu ?? draft.resources.cpu} CPU / ${draft.resources.maximumRam ?? draft.resources.ram} GB`;
  // Why the chosen preset's maximum is lower here than elsewhere.
  const cappedNote = currentFittedPreset?.capped
    ? destination.mode === "hivra-managed" && plan
      ? `Your ${plan.name} plan lets each ${draft.resourceKind ?? "agent"} use up to ${formatLaunchSize(plan.maxCpuPerAgent, plan.maxRamPerAgent)}, so ${currentFittedPreset.label}'s maximum stops there.`
      : `This server has ${formatLaunchSize(maximumCpuLimit, maximumRamLimit)} in total, so ${currentFittedPreset.label}'s maximum stops there.`
    : null;
  const cost = draft.profileId ? costSummary({
    profileId: draft.profileId,
    substrate,
    planName: plan?.name ?? null,
    cloudPlanAccess: planChecked && plan?.usage ? isPaidPlan(plan) ? "paid" : "free" : "unknown",
    modelNote: modelCostNote(draft.profileId, draft.modelAccess),
    planOnHold: planHold ? planHold.planName : null,
  }) : "";
  const whatItCanUse = draft.profileId ? capabilitySummary(draft.profileId, { browser: browserOn }) : "";
  const launchLabel = draft.profileId === "windows" ? "Start Windows setup"
    : digitalOceanLane ? "Launch and start billing"
    : `Launch ${currentProfile?.name ?? ""}`.trim();

  // Review lists each setting with its current value and its own Change
  // button (on/off settings are switches). Some launches have a choice only the
  // owner can make (the Windows ISO, a DigitalOcean team, a server to run on),
  // so those keep their controls open.
  const advancedForced = draft.profileId === "windows" || digitalOceanLane || whereForcedOpen;
  const sizeChangeable = !wholeProviderComputer && presetOptions.length > 0;
  const sizeOpen = sizeChangeable && sizeExpanded;
  const digitalOceanSize = digitalOceanLane && digitalOceanTarget ? digitalOceanSizeFor(digitalOceanTarget, draft.digitalOcean) : null;
  const summarySize = digitalOceanLane
    ? digitalOceanSize ? `${digitalOceanSizeLabel(digitalOceanSize)} DigitalOcean sandbox` : "No size available"
    : wholeProviderComputer
    ? "The whole server"
    : currentProfile?.sizing === "fixed"
      ? `${draft.resources.cpu} CPU / ${draft.resources.ram} GB · fixed size`
      : `${currentSizeLabel} · ${draft.resources.cpu} CPU / ${draft.resources.ram} GB`;

  const windowsCapacity = draft.profileId === "windows" ? (
    <section className={styles.windowsCapacity} aria-labelledby="windows-capacity-heading">
      <span id="windows-capacity-heading" className={styles.windowsCapacityLabel}>Where it runs</span>
      <div className={styles.windowsCapacityOptions} role="group" aria-label="Windows hosting destination">
        <button type="button" aria-pressed="false" disabled>
          <Cloud size={16} aria-hidden />
          <span><strong>Hivra Cloud</strong><small>Not available for Windows.</small></span>
        </button>
        <button type="button" aria-pressed={destination.mode === "self-managed"}
          disabled={destination.loading || destination.readyTargets.length === 0}
          onClick={() => chooseDestinationMode("self-managed")}
        >
          <Server size={16} aria-hidden />
          <span><strong>My server</strong><small>A server you connected that can run Windows.</small></span>
        </button>
      </div>
      {destination.mode === "self-managed" && destination.readyTargets.length > 0 ? (
        <label className={styles.windowsTarget}>
          Ready Windows host
          <select value={destination.selectedTargetId} onChange={event => chooseTarget(event.target.value)}>
            {!destination.selectedTarget ? <option value="" disabled>Choose a host</option> : null}
            {destination.readyTargets.map(target => <option key={target.id} value={target.id}>{target.displayName}</option>)}
          </select>
        </label>
      ) : null}
      {destination.deployment?.mode === "self-managed" ? <>
        <section className={styles.windowsMedia} aria-labelledby="windows-media-library-heading">
          <div className={styles.windowsMediaHeading}>
            <span id="windows-media-library-heading">Choose an ISO already on this host</span>
            <button type="button" disabled={windowsImagesLoading} onClick={() => setWindowsInventoryRevision(value => value + 1)}>Refresh</button>
          </div>
          {windowsImages.length > 0 ? (
            <label className={styles.windowsTarget}>
              Host ISO library
              <select
                aria-label="Your Windows ISO"
                value={draft.windowsIsoVolume ?? ""}
                onChange={event => {
                  const image = windowsImages.find(candidate => candidate.volume === event.target.value);
                  updateDraft({
                    windowsIsoVolume: event.target.value,
                    windowsIsoEvidence: image ? {
                      sizeBytes: image.sizeBytes,
                      modifiedAtSeconds: image.modifiedAtSeconds,
                      fileIdentitySha256: image.fileIdentitySha256,
                    } : null,
                    windowsIsoSource: image?.source ?? "unknown",
                    windowsRightsAttested: false,
                  });
                }}
              >
                <option value="" disabled>Choose a reusable host ISO</option>
                {windowsImages.map(image => (
                  <option key={image.volume} value={image.volume}>{image.name}{image.source === "windows-server-evaluation" ? " — Windows Server Evaluation (evaluation only)" : ""}</option>
                ))}
              </select>
            </label>
          ) : <small>No Windows ISO is stored on this host yet.</small>}
          <small>One host copy can be reused for multiple VMs; the ISO is not sent through your browser or Hivra storage.</small>
        </section>
        <details className={styles.windowsMedia}>
          <summary>Download directly from Microsoft</summary>
          <div className={styles.windowsDownloadGuide}>
            <p>1. Open Microsoft, choose the edition and language, then copy the final direct ISO link.</p>
            <div className={styles.windowsOfficialLinks}>
              <a href="https://www.microsoft.com/software-download/windows11" target="_blank" rel="noreferrer">Windows 11 download</a>
              <a href="https://www.microsoft.com/evalcenter/download-windows-server-2025" target="_blank" rel="noreferrer">Windows Server Evaluation</a>
            </div>
            <label className={styles.windowsTarget}>
              Media type
              <select aria-label="Microsoft Windows media type" value={windowsDownloadSource} onChange={event => {
                setWindowsDownloadSource(event.target.value as typeof windowsDownloadSource);
                updateDraft({ windowsRightsAttested: false });
              }}>
                <option value="windows-11">Windows 11</option>
                <option value="windows-server-evaluation">Windows Server Evaluation — evaluation only</option>
              </select>
            </label>
            <label className={styles.windowsDownloadUrl}>
              Final Microsoft ISO link
              <input aria-label="Final Microsoft ISO link" type="url" inputMode="url" autoCapitalize="none" autoCorrect="off"
                spellCheck={false} enterKeyHint="done" value={windowsDownloadUrl} onChange={event => {
                setWindowsDownloadUrl(event.target.value);
                updateDraft({ windowsRightsAttested: false });
              }} placeholder="https://software.download.prss.microsoft.com/…iso?…" />
            </label>
            {windowsIsoStorages.length > 0 ? <label className={styles.windowsTarget}>
              ISO storage on this host
              <select aria-label="ISO storage on this host" value={windowsDownloadStorage} onChange={event => setWindowsDownloadStorage(event.target.value)}>
                {windowsIsoStorages.map(storage => <option key={storage.id} value={storage.id}>{storage.label}</option>)}
              </select>
            </label> : <small>No active ISO-compatible Proxmox storage is available.</small>}
            <button className={styles.windowsDownloadAction} type="button" disabled={windowsDownloadStarting || Boolean(windowsDownloadTask && ["queued", "running"].includes(windowsDownloadTask.state)) || !windowsDownloadUrl.trim() || !windowsDownloadStorage || !draft.windowsRightsAttested} onClick={startWindowsDownload}>
              {windowsDownloadStarting ? "Starting…" : "Download to this host"}
            </button>
            {windowsDownloadTask ? <div className={styles.windowsDownloadStatus} role="status">
              {windowsDownloadTask.state === "succeeded"
                ? "Download complete. Refreshing the reusable host ISO library…"
                : windowsDownloadTask.state === "failed"
                  ? windowsDownloadTask.message || "Download failed. Generate a fresh Microsoft link and retry."
                  : `Downloading on the host${windowsDownloadTask.bytesDownloaded > 0 ? ` · ${(windowsDownloadTask.bytesDownloaded / 1024 ** 3).toFixed(2)} GB` : ""}…`}
            </div> : null}
            <small>Microsoft download links can expire. Hivra accepts only approved Microsoft HTTPS CDN links and does not follow redirects.</small>
          </div>
        </details>
        <label className={styles.windowsAttestation}>
          <input
            type="checkbox"
            checked={draft.windowsRightsAttested}
            onChange={event => updateDraft({ windowsRightsAttested: event.target.checked })}
          />
          <span>I accept Microsoft&apos;s applicable terms and confirm I have the rights to download, install, and use this image. Hivra does not provide the media, licence, product key, activation, or a compliance determination. Windows Server Evaluation is evaluation-only.</span>
        </label>
      </> : null}
      {!destination.loading && destination.readyTargets.length === 0 ? (
        <small className={styles.windowsCapacityNotice}>
          {destination.incompatibleReadyTargetCount > 0
            ? "Your ready hosts do not have current Windows compatibility evidence. "
            : "No compatible Windows host is ready. "}
          <button type="button" className={styles.inlineAction} onClick={() => setCapacitySheetOpen(true)}>Add capacity</button>
        </small>
      ) : null}
    </section>
  ) : null;

  return (
    <main ref={journeyRef} className={styles.page} data-stage={draft.stage} data-testid="launch-journey">
      <header className={styles.header}>
        {/* A desktop app's toolbar already names Launch. */}
        <span className={styles.brand} data-web-chrome>Launch</span>
        <Stepper current={visibleStep(draft.stage)} />
      </header>

      {draft.stage === "choose" && aboutTile ? (
        <LaunchCatalogPage
          profileId={aboutTile.id}
          name={aboutTile.name}
          description={tileDescription(aboutTile, managedLinuxSandboxEligible)}
          icon={aboutTile.icon}
          fit={<FitBadge fit={launchFit(launchProfileFitSubject(aboutTile.id, { managedLinuxSandboxEligible }), fitEvidence)} />}
          selfHosted={selfHosted}
          related={relatedCatalogItems(aboutTile.id, agentTiles).map(renderTile)}
          onBack={closeAbout}
          onReview={() => chooseProfile(aboutTile.id)}
        />
      ) : null}

      {draft.stage === "choose" && !aboutTile ? (
        <section className={styles.stage} aria-labelledby="launch-choose-heading">
          <div className={styles.stageIntro}>
            <span className={styles.eyebrow}>Start something new</span>
            <h1 id="launch-choose-heading">What do you want to launch?</h1>
            <p>Pick an agent or a computer. Hivra suggests where it runs and how big it is, and you review everything before anything starts.</p>
          </div>
          {upgradeNotice}
          {templateProblem ? (
            <div className={styles.blocker} role="alert">
              <AlertTriangle size={16} aria-hidden />
              <span><strong>{templateProblem.message}</strong>
                {templateProblem.status === "failed" ? (
                  <span className={styles.blockerActions}>
                    <button type="button" onClick={() => setTemplateLookupRevision(value => value + 1)}>Try again</button>
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          {liteHandoffProblem ? (
            <div className={styles.blocker} role="alert">
              <AlertTriangle size={16} aria-hidden />
              <span><strong>{liteHandoffProblem.message}</strong>
                {liteHandoffProblem.status === "failed" ? (
                  <span className={styles.blockerActions}>
                    <button type="button" onClick={() => setLiteHandoffRevision(value => value + 1)}>Try again</button>
                  </span>
                ) : null}
              </span>
            </div>
          ) : null}
          {draft.liteHandoff ? (
            <div className={styles.notice} role="status" data-testid="lite-handoff-notice">
              <Check size={16} aria-hidden />
              <span className={styles.noticeBody}>
                <span>
                  {`Upgrading personal agent "${draft.liteHandoff.name}". Pick an agent below to carry over its name${draft.liteHandoff.context ? ", instructions" : ""}${draft.liteHandoff.noteCount > 0 ? ` and ${draft.liteHandoff.noteCount} saved ${draft.liteHandoff.noteCount === 1 ? "note" : "notes"}` : ""}${draft.liteHandoff.sharedMemoryConnected ? " (Shared Memory stays connected)" : ""}.`}
                </span>
                <span className={styles.noticeActions}>
                  <button
                    type="button"
                    onClick={() => {
                      if (typeof window !== "undefined") {
                        const url = new URL(window.location.href);
                        if (url.searchParams.has("fromLite")) {
                          url.searchParams.delete("fromLite");
                          window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
                        }
                      }
                      updateDraft({ liteHandoff: null });
                    }}
                  >
                    Start fresh
                  </button>
                </span>
              </span>
            </div>
          ) : null}
          {planHold ? (
            <div className={styles.blocker} role="alert">
              <AlertTriangle size={16} aria-hidden />
              <span><strong>{planHoldMessage(planHold)}</strong>
                <span className={styles.blockerActions}>
                  <Link href={billingSettleHref(draft.launchRequestId)}>{planHoldAction(planHold)}</Link>
                </span>
              </span>
            </div>
          ) : planChecked && plan?.usage && !isPaidPlan(plan) && !selfHosted ? (
            <div className={styles.notice} role="status" data-testid="launch-free-notice">
              <Cloud size={16} aria-hidden />
              <span className={styles.noticeBody}>
                <span>Hivra Cloud is part of a paid plan, from {firstPaidPrice} a month. On Free you can run Claude Code, Codex and other agents on a Proxmox VE server you connect, or Linux Sandbox on an Ubuntu server. Hermes needs a paid plan.</span>
                <span className={styles.noticeActions}>
                  <Link href="/dashboard/billing">See plans</Link>
                  <button type="button" onClick={() => setCapacitySheetOpen(true)}>Connect my own server</button>
                </span>
              </span>
            </div>
          ) : null}
          {planChecked && !plan?.usage && !selfHosted ? (
            <div className={styles.blocker} role="alert">
              <AlertTriangle size={16} aria-hidden />
              <span><strong>We couldn&apos;t check your plan, so we can&apos;t show what fits it yet.</strong>
                <span className={styles.blockerActions}><button type="button" onClick={recheckPlan}>Check again</button></span>
              </span>
            </div>
          ) : null}
          {catalogOn ? (
            <LaunchCatalogToolbar
              filter={catalogFilter}
              onChange={setCatalogFilter}
              counts={{ all: agentTiles.length + computerTiles.length, agent: agentTiles.length, computer: computerTiles.length }}
              jobs={catalogJobCounts(agentTiles)}
            />
          ) : null}
          {isGithubDeployEnabled() ? (
            <GitHubDeployPanel initialRepoUrl={githubParam} onSelectGitHubDeploy={chooseGitHubDeploy} />
          ) : null}
          {requestedKindParam === "computer" ? [computerSection, agentSection] : [agentSection, computerSection]}
          {catalogFiltered && !agentSection && !computerSection ? (
            <p className={catalogStyles.empty} role="status">
              Nothing matches. Try fewer words, or{" "}
              <button type="button" className={styles.inlineAction} onClick={() => setCatalogFilter(NO_CATALOG_FILTER)}>show everything</button>
            </p>
          ) : null}
          <p className={styles.chooseAside}>
            Saved an agent as a template? <Link href="/dashboard/templates">Start from a template</Link>
          </p>
          {footer(null, false)}
        </section>
      ) : null}

      {draft.stage === "review" && currentProfile && draft.profileId ? (
        <section className={styles.stage} aria-labelledby="launch-review-heading">
          <div className={styles.stageIntro}>
            <span className={styles.eyebrow}>Review</span>
            <h1 id="launch-review-heading">Review and launch {draft.name.trim() || currentProfile.name}</h1>
            <p>{draft.profileId === "windows"
              ? "Choose the server and the ISO. Hivra Cloud isn't available for Windows."
              : selfManagedOnly
                ? `${currentProfile.name} runs on a Linux server you connected. Check the settings, then launch. Nothing starts until you do.`
                : "Hivra picked sensible settings. Check them, change anything you like, then launch. Nothing starts until you do."}</p>
          </div>
          {upgradeNotice}
          {draft.template ? (
            <div className={styles.notice} role="status">
              <Check size={16} aria-hidden />
              <span>{`Starting from the template “${draft.template.name ?? currentProfile.name}”. Its focus, personality and skills come with it.`}</span>
            </div>
          ) : null}
          {draft.liteHandoff && draft.resourceKind === "agent" ? (() => {
            const carriesContext = !digitalOceanLane && profileCarriesLiteContext(draft.profileId);
            const carriesShared =
              !digitalOceanLane &&
              draft.liteHandoff.sharedMemoryConnected &&
              isSharedMemoryCompatibleType(draft.profileId) &&
              sharedMemoryEnabled;
            return (
              <div className={styles.notice} role="status" data-testid="lite-handoff-review-notice">
                <Check size={16} aria-hidden />
                <span>
                  {digitalOceanLane
                    ? `Upgrading personal agent "${draft.liteHandoff.name}". Its name carries over; DigitalOcean starts from its own setup.`
                    : carriesContext
                      ? `Upgrading personal agent "${draft.liteHandoff.name}". Its name${draft.liteHandoff.context ? ", instructions" : ""}${draft.liteHandoff.noteCount > 0 ? ` and ${draft.liteHandoff.noteCount} ${draft.liteHandoff.noteCount === 1 ? "note" : "notes"}` : ""}${carriesShared ? ", plus Shared Memory," : ""} carry over onto this computer.`
                      : `Upgrading personal agent "${draft.liteHandoff.name}". Its name${carriesShared ? " and Shared Memory" : ""} carry over onto this computer.`}
                </span>
              </div>
            );
          })() : null}
          <div className={styles.planCard} role="group" aria-label="Name">
            <label className={`${styles.planRow} ${styles.nameField}`}>
              <span className={styles.planLabel}>{draft.resourceKind === "computer" ? "Computer name" : "Agent name"}</span>
              <span className={styles.planValue}>
                <input
                  aria-label={draft.resourceKind === "computer" ? "Computer name" : "Agent name"}
                  aria-invalid={nameProblem ? true : undefined}
                  aria-describedby="launch-name-hint"
                  value={draft.name}
                  maxLength={hermes ? HERMES_NAME_MAX_LENGTH : LAUNCH_NAME_MAX_LENGTH}
                  autoCapitalize="none"
                  autoComplete="off"
                  autoCorrect="off"
                  spellCheck={false}
                  enterKeyHint="done"
                  onKeyDown={event => { if (event.key === "Enter" && !event.nativeEvent.isComposing) event.currentTarget.blur(); }}
                  onChange={event => {
                    autoNameRef.current = null;
                    updateDraft({ name: event.target.value });
                  }}
                />
                <small id="launch-name-hint" data-problem={nameProblem ? true : undefined}>{nameProblem ?? "This is how it will appear in Hivra."}</small>
              </span>
            </label>
          </div>
          <section className={styles.settings} aria-labelledby="launch-settings-heading">
            <div className={styles.settingsHeader}>
              <h2 id="launch-settings-heading">{advancedForced ? "Your launch" : "Settings"}</h2>
            </div>
            <div id="launch-settings" className={styles.planCard} role="group" aria-label="Launch settings">
              {draft.profileId === "github-app" && draft.githubDeploy ? (
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>GitHub repo</span>
                  <span className={styles.planValue}>
                    <span className={styles.planSummary}>
                      <strong>{draft.githubDeploy.repoFullName}</strong>
                      <small>
                        {describeGitHubRuntimeImages(draft.githubDeploy.runtime).join(", ")} · License:{" "}
                        {draft.githubDeploy.licenseSpdx && draft.githubDeploy.licenseSpdx !== "NOASSERTION"
                          ? draft.githubDeploy.licenseSpdx
                          : draft.githubDeploy.licenseName && draft.githubDeploy.licenseName.toLowerCase() !== "other"
                            ? draft.githubDeploy.licenseName
                            : "Custom / Source-available"}
                      </small>
                    </span>
                    <button
                      type="button"
                      className={styles.inlineAction}
                      onClick={() => updateDraft({ stage: "choose" })}
                    >
                      Change repo
                    </button>
                  </span>
                </div>
              ) : null}
              {draft.profileId !== "windows" ? (
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Where it runs</span>
                  <span className={styles.planValue}>
                    <span className={styles.planSummary}>
                      <strong>{whereTitle}</strong>
                      {whereDetail ? <small>{whereDetail}</small> : null}
                    </span>
                    {!whereForcedOpen ? (
                      <button
                        type="button"
                        className={styles.inlineAction}
                        aria-expanded={whereOpen}
                        aria-controls="launch-where-it-runs"
                        aria-label={whereOpen ? "Done with where it runs" : "Change where it runs"}
                        onClick={() => setWhereExpanded(open => !open)}
                      >
                        {whereOpen ? "Done" : "Change"}
                      </button>
                    ) : null}
                  </span>
                </div>
              ) : null}
              {draft.profileId === "windows" ? windowsCapacity : whereOpen ? (
                <div id="launch-where-it-runs" className={styles.planPanel}>
                  <DeploymentDestinationControl
                    state={{ ...destination, setMode: chooseDestinationMode, setSelectedTargetId: chooseTarget }}
                    managedAvailable={!selfManagedOnly}
                    ownServerSupported={!runsOnHivraCloudOnly(draft.profileId)}
                    runtimeName={currentProfile.name}
                    resourceLabel={draft.resourceKind ?? "agent"}
                    capacitySetupHref={capacitySetupHref}
                    onSetUpCapacity={() => setCapacitySheetOpen(true)}
                    otherSelected={digitalOceanLane}
                    otherOptions={digitalOceanChoices.map(team => (
                      <DestinationOption
                        key={team.id}
                        selected={digitalOceanLane && digitalOceanTarget?.id === team.id}
                        onClick={() => chooseDigitalOcean(team.id)}
                        icon={<Droplet size={16} aria-hidden="true" />}
                        title={`DigitalOcean · ${team.displayName}`}
                        detail="A sandbox on your own DigitalOcean team. DigitalOcean bills it per second."
                      />
                    ))}
                  />
                </div>
              ) : null}

              {draft.profileId === "windows" ? <>
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Installation media</span>
                  <span className={styles.planSummary}>
                    <strong>{draft.windowsIsoVolume ?? "No ISO selected"}</strong>
                    <small>{draft.windowsIsoSource === "windows-server-evaluation" ? "Windows Server Evaluation — evaluation only. " : ""}Already stored on your Proxmox host; Hivra does not upload or redistribute it.</small>
                  </span>
                </div>
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Rights</span>
                  <span className={styles.planSummary}>
                    <strong>{draft.windowsRightsAttested ? "Attestation will be stamped to your account at launch." : "Not confirmed"}</strong>
                  </span>
                </div>
              </> : null}

              {digitalOceanLane ? (digitalOceanTarget && digitalOceanHarness ? (<>
                <DigitalOceanLaunchPlan
                  target={digitalOceanTarget}
                  harness={digitalOceanHarness}
                  agentName={draft.name}
                  choice={draft.digitalOcean}
                  onChange={updateDigitalOcean}
                  pastedKey={currentPastedKey}
                  onPastedKeyChange={setCurrentPastedKey}
                  savedKeys={savedKeys}
                  problem={modelProblem}
                  balance={digitalOceanBalance}
                />
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Size</span>
                  <span className={styles.planSummary}><strong>{summarySize}</strong></span>
                </div>
                {digitalOceanSummary ? (
                  <div className={styles.planRow}>
                    <span className={styles.planLabel}>Model access</span>
                    <span className={styles.planSummary}><strong>{digitalOceanSummary}</strong></span>
                  </div>
                ) : null}
              </>) : null) : (<>
              <div className={styles.planRow}>
                <span className={styles.planLabel}>Size</span>
                <span className={styles.planValue}>
                  <span className={styles.planSummary}>
                    <strong>{summarySize}</strong>
                    {wholeProviderComputer ? <small>Launch uses this server&apos;s CPU and memory as they are. It doesn&apos;t resize the server or reserve a smaller slice.</small> : null}
                  </span>
                  {sizeChangeable ? (
                    <button
                      type="button"
                      className={styles.inlineAction}
                      aria-expanded={sizeOpen}
                      aria-controls="launch-size-choices"
                      aria-label={sizeOpen ? "Done with size" : "Change size"}
                      onClick={() => setSizeExpanded(open => !open)}
                    >
                      {sizeOpen ? "Done" : "Change"}
                    </button>
                  ) : null}
                </span>
              </div>
              {sizeOpen ? (
                <div id="launch-size-choices" className={styles.planPanel}>
                  <span className={styles.sizeChooser}>
                    <span className={styles.presets} role="group" aria-label="Size">
                      {presetOptions.map(preset => {
                        const fits = preset.fits;
                        const selected = currentPreset?.id === preset.id;
                        return (
                          <button
                            key={preset.id}
                            type="button"
                            aria-pressed={selected}
                            // The chosen size is never shown pressed but
                            // disabled; the blocker below says what to change.
                            disabled={!fits && !selected}
                            onClick={() => choosePreset(preset)}
                          >
                            <strong>{preset.label}</strong>
                            <small>{formatLaunchSize(preset.resources.cpu, preset.resources.ram)}</small>
                            {!fits ? <small>{destination.mode === "hivra-managed" ? "Over your plan" : "Too big for this server"}</small> : null}
                          </button>
                        );
                      })}
                    </span>
                    <strong className={styles.sizeSummary}>{sizeSummary}</strong>
                    {cappedNote ? <small>{cappedNote}</small> : null}
                    <small>{gvisorComputer
                      ? "The sandbox always keeps its full CPU and memory, and never uses more."
                      : pinnedSize
                        ? `${currentProfile.name} always keeps this CPU and memory, and never uses more.`
                        : "Reserved memory is always kept for this computer. It can use more, up to the maximum, only while the host has spare room."}</small>
                    <button
                      type="button"
                      className={styles.inlineAction}
                      aria-expanded={customizeOpen}
                      aria-controls="launch-customize-size"
                      onClick={() => setCustomizeOpen(open => !open)}
                    >
                      {customizeOpen ? "Hide custom size" : "Customize"}
                    </button>
                  </span>
                </div>
              ) : null}
              {sizeOpen && customizeOpen ? (
                <div id="launch-customize-size" className={`${styles.planPanel} ${styles.advanced}`}>
                  <p className={styles.customizeNote}>{destination.mode === "hivra-managed"
                    ? "Reserved CPU and memory count against your plan's pool. Cores are shared, so speed isn't guaranteed."
                    : "Reserved CPU and memory count against this server's capacity. Cores are shared, so speed isn't guaranteed."}</p>
                  <div className={styles.advancedBody}>
                    <fieldset aria-label="Reserved CPU">
                      <legend>Reserved CPU</legend>
                      <div>{currentProfile.cpuOptions.filter(cpu => cpu >= (resourceFloor?.cpu ?? 0)).map(cpu => (
                        <button key={cpu} type="button" disabled={cpu > reservedCpuLimit} aria-pressed={draft.resources.cpu === cpu} onClick={() => updateDraft({ resources: { ...draft.resources, cpu, maximumCpu: pinnedSize ? cpu : Math.max(cpu, draft.resources.maximumCpu ?? draft.resources.cpu), source: "custom" } })}>{cpu} CPU</button>
                      ))}</div>
                    </fieldset>
                    {!pinnedSize ? <fieldset aria-label="Maximum CPU">
                      <legend>Maximum CPU</legend>
                      <div>{currentProfile.cpuOptions.filter(cpu => cpu >= draft.resources.cpu).map(cpu => (
                        <button key={cpu} type="button" disabled={cpu > maximumCpuLimit} aria-pressed={(draft.resources.maximumCpu ?? draft.resources.cpu) === cpu} onClick={() => updateDraft({ resources: { ...draft.resources, maximumCpu: cpu, source: "custom" } })}>{cpu} CPU</button>
                      ))}</div>
                    </fieldset> : null}
                    <fieldset aria-label="Reserved memory">
                      <legend>Reserved memory</legend>
                      <div>{currentProfile.ramOptions.filter(ram => ram >= (resourceFloor?.ram ?? 0)).map(ram => (
                        <button key={ram} type="button" disabled={ram > reservedRamLimit} aria-pressed={draft.resources.ram === ram} onClick={() => updateDraft({ resources: { ...draft.resources, ram, maximumRam: pinnedSize ? ram : Math.max(ram, draft.resources.maximumRam ?? draft.resources.ram), source: "custom" } })}>{ram} GB</button>
                      ))}</div>
                    </fieldset>
                    {!pinnedSize ? <fieldset aria-label="Maximum memory">
                      <legend>Maximum memory</legend>
                      <div>{currentProfile.ramOptions.filter(ram => ram >= draft.resources.ram).map(ram => (
                        <button key={ram} type="button" disabled={ram > maximumRamLimit} aria-pressed={(draft.resources.maximumRam ?? draft.resources.ram) === ram} onClick={() => updateDraft({ resources: { ...draft.resources, maximumRam: ram, source: "custom" } })}>{ram} GB</button>
                      ))}</div>
                    </fieldset> : null}
                  </div>
                </div>
              ) : null}

              {hasBrowser && draft.profileId ? (
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Browser</span>
                  <span className={styles.planValue}>
                    <span className={styles.planSummary}>
                      <strong>{draft.browser ? "On" : "Off"}</strong>
                      <small id="launch-browser-help">
                        {browserCopy(draft.profileId)} Needs at least {formatLaunchSize(browserFloorFor(draft.profileId).cpu, browserFloorFor(draft.profileId).ram)} with
                        the browser, or {formatLaunchSize(baseFloorFor(draft.profileId).cpu, baseFloorFor(draft.profileId).ram)} without it.
                        {destination.mode === "hivra-managed" && plan && !isPaidPlan(plan) ? " On Hivra Cloud, the browser needs a paid plan." : null}
                      </small>
                    </span>
                    <button
                      type="button"
                      role="switch"
                      className={styles.switch}
                      aria-checked={draft.browser}
                      aria-label={`Browser for ${currentProfile.name}`}
                      aria-describedby="launch-browser-help"
                      onClick={() => chooseBrowser(!draft.browser)}
                    />
                  </span>
                </div>
              ) : null}

              {modelAccessShown && draft.profileId ? (
                <div className={`${styles.planRow} ${styles.modelAccessRow}`}>
                  <span className={styles.planLabel} aria-hidden>Model access</span>
                  <ModelAccessControl
                    profileId={draft.profileId}
                    agentName={draft.name}
                    access={draft.modelAccess}
                    options={modelOptions}
                    onChange={updateModelAccess}
                    pastedKey={currentPastedKey}
                    onPastedKeyChange={setCurrentPastedKey}
                    savedKeys={savedKeys}
                    providers={keyProviders}
                    balance={creditsBalance}
                    onAddCredit={() => setDepositOpen(true)}
                    problem={modelProblem}
                  />
                </div>
              ) : null}
              {hermes ? (
                <div className={styles.planRow}>
                  <span className={styles.planLabel}>Memory</span>
                  <span className={styles.planValue}>
                    <span className={styles.planSummary}>
                      <strong>{hermesMemoryKey && draft.sendMemoryKey
                        ? `Honcho, with your saved key ${savedKeyHint(hermesMemoryKey)}, sent to ${draft.name.trim() || "Hermes"}'s computer`
                        : "Kept on its own computer"}</strong>
                      {hermesMemoryKey ? <small id="launch-memory-help">It gives Hermes long-term memory in your Honcho account, for this launch only. Leave it off to launch without it.</small> : null}
                    </span>
                    {hermesMemoryKey ? (
                      <button
                        type="button"
                        role="switch"
                        className={styles.switch}
                        aria-checked={draft.sendMemoryKey}
                        aria-label={`Send my saved Honcho key ${savedKeyHint(hermesMemoryKey)} to ${draft.name.trim() || "Hermes"}'s computer`}
                        aria-describedby="launch-memory-help"
                        onClick={() => updateDraft({ sendMemoryKey: !draft.sendMemoryKey })}
                      />
                    ) : null}
                  </span>
                </div>
              ) : null}
              </>)}
            </div>
          </section>
          <dl className={styles.review} aria-label="Cost">
            {draft.resourceKind === "agent" && !digitalOceanLane && isSharedMemoryCompatibleType(draft.profileId) && sharedMemoryAutoJoin ? (
              <div>
                <dt>Shared Memory</dt>
                <dd>
                  <label className={styles.browserChoice}>
                    <input
                      type="checkbox"
                      checked={sharedMemoryEnabled}
                      onChange={event => setSharedMemoryEnabled(event.target.checked)}
                    />
                    <span>
                      <strong>Connect to Shared Memory (uncheck to keep this agent isolated)</strong>
                    </span>
                  </label>
                </dd>
              </div>
            ) : draft.resourceKind === "agent" && !digitalOceanLane && isSharedMemoryCompatibleType(draft.profileId) && sharedMemoryCanOptIn ? (
              <div>
                <dt>Shared Memory</dt>
                <dd style={{ display: "grid", gap: "0.5rem" }}>
                  <span>
                    Enable Shared Memory across all your agents (stores shared notes on Hivra Cloud — inspect, export, or erase anytime)
                  </span>
                  <span style={{ display: "flex", alignItems: "center", gap: "0.6rem", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      className={styles.secondaryAction}
                      disabled={sharedMemoryOptingIn}
                      onClick={() => void handleInlineSharedMemoryOptIn()}
                    >
                      {sharedMemoryOptingIn ? "Enabling…" : "Enable Shared Memory"}
                    </button>
                    {sharedMemoryOptInError ? (
                      <small role="alert">{sharedMemoryOptInError}</small>
                    ) : null}
                  </span>
                </dd>
              </div>
            ) : null}
            <div><dt>Cost</dt><dd>{digitalOceanLane
              ? <>DigitalOcean bills this sandbox per second while it runs, to your team.{digitalOceanBalance.balance && digitalOceanBalance.balance.state !== "unreadable"
                ? <small>Prepaid balance {formatDigitalOceanBalance(digitalOceanBalance.balance.balance)}</small> : null}</>
              : cost}</dd></div>
          </dl>
          <details className={styles.technical}>
            <summary>More details</summary>
            <dl className={styles.plainList} aria-label="Launch review">
              <div><dt>{draft.resourceKind === "agent" ? "Your agent can use" : "You can use"}</dt><dd>{digitalOceanLane
                ? "Its own DigitalOcean sandbox and /workspace. Chat and files through Hivra. No browser, desktop or terminal."
                : whatItCanUse}</dd></div>
              {draft.resourceKind === "agent" && draft.profileId ? <div><dt>You can see its work in</dt><dd>{
                // The same decision that draws the agent page's tabs and the note
                // Hivra gives the agent about its computer (ATT-15).
                agentLaunchWatchRow(digitalOceanLane
                  ? { type: draft.profileId, computer_substrate: "do-managed-session", deployment_mode: "self-managed" }
                  : { type: draft.profileId, computer_substrate: substrate === "provider-vm" ? "provider-vm" : "proxmox-kvm",
                    deployment_mode: destination.mode }, { browser: digitalOceanLane ? false : browserOn })}</dd></div> : null}
              {draft.template ? <div><dt>Template</dt><dd>{draft.template.name ?? "Saved template"}<small>{digitalOceanLane
                ? "Not applied on DigitalOcean: its sandbox starts from DigitalOcean's own setup."
                : "Its focus, personality and skills are applied when it launches."}</small></dd></div> : null}
              {draft.liteHandoff && draft.resourceKind === "agent" ? (() => {
                const carriesContext = !digitalOceanLane && profileCarriesLiteContext(draft.profileId);
                const carriesShared =
                  !digitalOceanLane &&
                  draft.liteHandoff.sharedMemoryConnected &&
                  isSharedMemoryCompatibleType(draft.profileId) &&
                  sharedMemoryEnabled;
                const detail = digitalOceanLane
                  ? "Name carried over; DigitalOcean starts from its own setup."
                  : carriesContext
                    ? draft.liteHandoff.context
                      ? carriesShared
                        ? draft.liteHandoff.noteCount > 0
                          ? "Name, instructions, saved notes, and Shared Memory carry over at launch."
                          : "Name, instructions, and Shared Memory carry over at launch."
                        : draft.liteHandoff.noteCount > 0
                          ? "Name, instructions, and saved notes carry over at launch."
                          : "Name and instructions carry over at launch."
                      : carriesShared
                        ? "Name and Shared Memory carry over at launch."
                        : "Name carries over at launch."
                    : carriesShared
                      ? "Name and Shared Memory carry over at launch."
                      : "Name carries over at launch.";
                return (
                  <div>
                    <dt>Upgraded from</dt>
                    <dd>
                      {draft.liteHandoff.name}
                      <small>{detail}</small>
                    </dd>
                  </div>
                );
              })() : null}
              {digitalOceanLane && draft.digitalOcean.firstTask.trim()
                ? <div><dt>First task</dt><dd>{draft.digitalOcean.firstTask.trim()}<small>Sent right after Hivra&apos;s setup note.</small></dd></div>
                : null}
            </dl>
          </details>
          <details className={styles.technical}>
            <summary>Technical details</summary>
            <dl aria-label="Technical details">
              {digitalOceanLane ? <>
                <div><dt>Isolation</dt><dd>DigitalOcean sandbox microVM</dd></div>
                <div><dt>Agent</dt><dd>{digitalOceanHarness ?? currentProfile.runtimeId} on DigitalOcean Managed Agents</dd></div>
                {digitalOceanTarget ? <div><dt>Team id</dt><dd>{digitalOceanTarget.id}</dd></div> : null}
              </> : <>
                <div><dt>Isolation</dt><dd>{isolationDetail(substrate)}</dd></div>
                <div><dt>Runtime</dt><dd>{currentProfile.runtimeId}{hasBrowser ? ` · browser ${draft.browser ? "on" : "off"}` : ""}</dd></div>
                {destination.mode === "self-managed" && destination.selectedTarget ? <div><dt>Server id</dt><dd>{destination.selectedTarget.id}</dd></div> : null}
              </>}
              <div><dt>Launch request</dt><dd>{draft.launchRequestId}</dd></div>
            </dl>
          </details>
          {capacityBlocker ? (
            <div className={styles.blocker} role={destination.loading || !planChecked ? "status" : "alert"}>
              <AlertTriangle size={16} aria-hidden />
              <span><strong>{capacityBlocker}</strong>{blockerActions}</span>
              {paywallMoments}
            </div>
          ) : null}
          {draft.error ? <div className={styles.blocker} role="alert"><AlertTriangle size={16} aria-hidden /><span><strong>{draft.error}</strong>
            {draft.errorAction ? <span className={styles.blockerActions}>
              <Link href={draft.errorAction.href}>{draft.errorAction.label}</Link>
            </span> : null}
          </span></div> : null}
          {draft.result?.status === "error" ? <div className={styles.blocker}>
            <AlertTriangle size={16} aria-hidden />
            <span><strong>Part of this launch was created and can be removed.</strong>
              <Link href={`/dashboard/agent/${encodeURIComponent(draft.result.id)}?tab=manage&section=advanced#danger`}>Open it to delete</Link>
            </span>
          </div> : null}
          {footer(primary(launchLabel, () => void submit(), Boolean(capacityBlocker
            || (digitalOceanLane ? !digitalOceanTarget : !destination.deployment) || nameProblem || modelProblem
            || (draft.profileId === "github-app" && (!draft.githubDeploy?.licenseAccepted || !draft.githubDeploy?.runtime)))))}
        </section>
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "submitting" ? (
        <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-progress-heading" role="status" aria-live="polite">
          <span aria-hidden="true" style={{ display: "inline-flex", flexShrink: 0 }}><ThinkingOrb state="working" size={32} /></span>
          <span className={styles.eyebrow}>Launch in progress</span>
          <h1 id="launch-progress-heading">Confirming your launch…</h1>
          <p>Hivra is checking the request for {draft.name.trim()}. When the launch is confirmed, you can open it here.</p>
          <p className={styles.observed}>
            {observedLaunchText(observation, resumeMode === "resend")}
            {draft.submittedAt ? <> · Sent <SentAgo since={Date.parse(draft.submittedAt)} /> ago</> : null}
          </p>
        </section>
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "accepted" && draft.result && hermes && !digitalOceanLane ? (
        <HermesLaunched
          name={draft.result.name || draft.name.trim()}
          instanceId={draft.result.id}
          href={launchResultHref(draft, draft.result.id)}
          onLeave={() => clearLaunchDraft(storageOwner)}
          onStartNew={startNew}
        />
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "accepted" && draft.result && !hermes && !digitalOceanLane && holdsForReadiness(draft.profileId) ? (
        <AgentLaunched
          name={draft.result.name || draft.name.trim()}
          agentId={draft.result.id}
          href={launchResultHref(draft, draft.result.id)}
          readyLabel="Open my agent"
          onLeave={() => clearLaunchDraft(storageOwner)}
          onStartNew={startNew}
        />
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "accepted" && draft.result && (digitalOceanLane || (!hermes && !holdsForReadiness(draft.profileId))) ? (
        <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-accepted-heading">
          <span className={styles.successIcon}><Check size={24} aria-hidden /></span>
          <span className={styles.eyebrow}>Launch accepted</span>
          <h1 id="launch-accepted-heading">{draft.profileId === "windows" ? "Windows setup has started." : `${currentProfile.name} is being created.`}</h1>
          <p>{draft.profileId === "windows"
            ? "Open the setup record to follow provisioning. Finish installation from the Proxmox console before Hivra can expose a desktop connection."
            : "Open it now to follow observed provisioning and continue into its native surface."}</p>
          <Link className={styles.primaryAction} data-testid="launch-primary-action" href={launchResultHref(draft, draft.result.id)} onClick={() => clearLaunchDraft(storageOwner)}>
            {draft.profileId === "windows" ? "Continue Windows setup" : `Open ${currentProfile.name}`} <ArrowRight size={15} aria-hidden />
          </Link>
        </section>
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "uncertain" ? (
        <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-uncertain-heading">
          <span className={styles.warningIcon}><AlertTriangle size={24} aria-hidden /></span>
          <span className={styles.eyebrow}>Not confirmed yet</span>
          <h1 id="launch-uncertain-heading">{resumeMode === "observe" ? "We couldn't confirm the launch yet." : "Launch could not be confirmed."}</h1>
          <p>{resumeMode === "observe"
            ? `The request may already have reached Hivra. Check again looks for ${draft.name.trim()}; it won't start a second one.`
            : "The request may already have reached Hivra. Checking again uses the same request, so it won't start a second one."}</p>
          {draft.error ? <div className={styles.blocker} role="status"><AlertTriangle size={16} aria-hidden /><strong>{draft.error}</strong></div> : null}
          {reconcileNote ? <div className={styles.blocker} role="status"><AlertTriangle size={16} aria-hidden /><strong>{reconcileNote}</strong></div> : null}
          {resendNeedsKey ? (
            <label className={styles.resendKey}>
              <span>Paste your API key again to check this same launch. It isn&apos;t kept in this browser.</span>
              <input
                type="password"
                value={currentPastedKey}
                onChange={event => setCurrentPastedKey(event.target.value)}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                data-ph-no-capture="true"
                className="ph-no-capture"
                aria-label="API key"
              />
            </label>
          ) : null}
          {resumeMode === "observe" ? (
            <button
              type="button"
              className={styles.primaryAction}
              data-testid="launch-primary-action"
              onClick={() => void checkAgain()}
              disabled={reconciling}
            >
              {reconciling ? "Checking…" : "Check again"} <ArrowRight size={15} aria-hidden />
            </button>
          ) : (
            <>
              <button
                type="button"
                className={styles.primaryAction}
                data-testid="launch-primary-action"
                onClick={() => void submit()}
                disabled={!draft.submittedDeployment || resendNeedsKey}
              >
                Resume same launch <ArrowRight size={15} aria-hidden />
              </button>
              {!digitalOceanLane ? (
                <button
                  type="button"
                  className={styles.outcomeLink}
                  onClick={() => void checkAgain()}
                  disabled={reconciling}
                >
                  {reconciling ? "Checking saved launch…" : "Check saved launch without resending"}
                </button>
              ) : null}
            </>
          )}
          <button type="button" className={styles.outcomeLink} onClick={startNew}>
            {!draft.submittedDeployment || (resumeMode === "observe" && reconcileNote)
              ? "Start a new launch"
              : "Discard & start a new launch"}
          </button>
          <Link className={styles.outcomeLink} href="/dashboard">Check Home</Link>
        </section>
      ) : null}

      {draft.stage === "launch" && currentProfile && draft.launchState === "failed" ? (
        <section className={`${styles.stage} ${styles.outcome}`} aria-labelledby="launch-failed-heading">
          <span className={styles.warningIcon}><AlertTriangle size={24} aria-hidden /></span>
          <span className={styles.eyebrow}>Launch stopped</span>
          <h1 id="launch-failed-heading">{resumeMode === "observe" ? "This launch didn't go through." : "Nothing new will be started from this receipt."}</h1>
          <p>{draft.error || "The launch was rejected before it could be accepted."}</p>
          <button type="button" className={styles.primaryAction} onClick={reviewFailedLaunch}>
            Review launch <ArrowRight size={15} aria-hidden />
          </button>
          <button type="button" className={styles.outcomeLink} onClick={startNew}>Start a new launch</button>
        </section>
      ) : null}

      {depositOpen ? (
        <ManagedVeniceDepositModal
          isOpen
          initialWalletType="card"
          onClose={() => setDepositOpen(false)}
          onRefreshSummary={() => setCreditsRevision(value => value + 1)}
        />
      ) : null}
      {capacitySheetOpen ? (
        <LaunchCapacitySheet
          launchResourceId={capacityResourceFor(draft.profileId)}
          onLaunchTarget={targetId => void chooseCapacityTarget(targetId)}
          onClose={closeCapacitySheet}
        />
      ) : null}
    </main>
  );
}
