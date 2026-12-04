import type { DigitalOceanSandboxSize } from "@/lib/infrastructure/contracts";
import {
  UNIVERSAL_CATALOG_IDS,
  UNIVERSAL_CATALOG_MANIFESTS,
  type UniversalCatalogAppId,
} from "@/lib/hivra/catalog-manifests";
import type {
  GitHubDeployRuntime,
  GitHubDetectionSource,
  GitHubLicenseCategory,
} from "@/lib/hivra/github-deploy";
import { recommendedResourceEnvelope } from "./resource-envelope";

export const LAUNCH_DRAFT_SCHEMA_VERSION = 1 as const;

/** Choose what to launch, review Hivra's plan for it, review the exact
 * changes, then launch. Drafts saved before the Choose screen merged the
 * type and profile screens are restored by the draft store. */
export type LaunchStage = "choose" | "plan" | "review" | "launch";
export type LaunchResourceKind = "agent" | "computer";
/** "hermes" is the Hermes instance lane; "hermes-computer" is Hermes as a Hivra
 * computer (the official Hermes, its own web UI), offered where the Hermes
 * computer lane is on. Both are named Hermes to the owner. */
export type LaunchAgentProfileId = "claude-code" | "codex" | "hermes" | "hermes-computer" | "openclaw" | "agent-zero" | "openbot" | "nuphos" | "aeon" | "deepseek-harness" | "github-app" | UniversalCatalogAppId;
export type LaunchComputerProfileId = "ubuntu-desktop" | "ubuntu-server" | "linux-terminal" | "claude-code-sandbox" | "omarchy" | "windows";
export type LaunchProfileId = LaunchAgentProfileId | LaunchComputerProfileId;
export type LaunchState = "idle" | "submitting" | "uncertain" | "accepted" | "failed";

export type LaunchResources = {
  /** Guaranteed allocation charged to capacity. */
  cpu: number;
  ram: number;
  /** Hard burst ceilings. Optional only for legacy persisted drafts. */
  maximumCpu?: number;
  maximumRam?: number;
  source: "recommended" | "custom";
};
export type WindowsIsoEvidence = {
  sizeBytes: number;
  modifiedAtSeconds: number;
  fileIdentitySha256: string;
};
export type WindowsIsoSource = "unknown" | "windows-11" | "windows-server-evaluation";
export type WindowsIsoDownloadDraft = {
  taskId: string;
  connectionId: string;
  targetId: string;
  expectedConnectionRevision: number;
  source: Exclude<WindowsIsoSource, "unknown">;
  storage: string;
  filename: string;
  state: "queued" | "running";
};

export type LaunchCapacityChoice =
  | { mode: "hivra-managed"; targetId: null }
  | { mode: "self-managed"; targetId: string | null }
  /** A DigitalOcean Managed Agents team the owner connected. It launches a
   * DigitalOcean sandbox, never a host or VM, so it never enters the host
   * deployment contracts. */
  | { mode: "digitalocean"; targetId: string };

/** Secret-free, immutable placement authority captured at the first submit.
 * An uncertain replay must send this exact snapshot even if live capacity
 * evidence or plan availability changes before the browser returns. */
export type LaunchDeploymentSnapshot =
  | { mode: "hivra-managed" }
  | {
      mode: "self-managed";
      connectionId: string;
      targetId: string;
      expectedConnectionRevision: number;
    }
  | { mode: "digitalocean"; connectionId: string; targetId: string };

/** Secret-free choices for a DigitalOcean sandbox. A pasted model key is
 * typed for one launch and lives only in the page's memory; a saved one is
 * named by its Vault id and sent only once the owner confirms it. */
export type LaunchDigitalOceanChoice = {
  size: DigitalOceanSandboxSize;
  /** "vendor": the agent's own provider key (Anthropic, OpenAI). "digitalocean-
   * inference": a DigitalOcean model access key and a model DigitalOcean serves. */
  modelMode: "vendor" | "digitalocean-inference";
  /** DigitalOcean Inference model slug; "" until chosen. */
  model: string;
  /** Optional first message, sent right after Hivra's setup note. */
  firstTask: string;
  /** Where the provider key comes from. Null until the owner picks: their
   * saved Vault key when they have one, otherwise a pasted key. */
  keySource: "saved" | "paste" | null;
  /** The saved Vault key the owner confirmed for this launch. */
  vaultKeyId: string | null;
  /** The owner ticked "Send this key to DigitalOcean" for this launch. */
  sendSavedKey: boolean;
  /** Save a pasted provider key in the Vault before launching. Off until ticked. */
  saveKey: boolean;
};

export const DEFAULT_DIGITALOCEAN_CHOICE: LaunchDigitalOceanChoice = {
  size: "mars-2vcpu-4gb",
  modelMode: "vendor",
  model: "",
  firstTask: "",
  keySource: null,
  vaultKeyId: null,
  sendSavedKey: false,
  saveKey: false,
};

type LaunchResult = {
  id: string;
  name: string;
  status: string;
};

/** How the agent reaches a model. "native" is the runtime's own sign-in or
 * setup inside it after it opens; "api-key" sends the owner's own provider
 * key to the agent's computer; "credits" bills Hivra credits. */
export type LaunchModelAccessMode = "native" | "api-key" | "credits";

/** Secret-free model choice. A pasted key never enters the draft: it lives
 * only in the page's memory for the launch it was typed into. */
export type LaunchModelAccess = {
  mode: LaunchModelAccessMode;
  /** "recommended" follows Hivra's default until the owner chooses. */
  source: "recommended" | "custom";
  /** Provider the key belongs to (always Venice outside Hermes). */
  provider: string;
  /** "" means the provider's first listed model. */
  model: string;
  keySource: "saved" | "paste";
  /** The saved Vault key chosen for this launch. */
  vaultKeyId: string | null;
  /** The owner ticked "Send this key to <name>'s computer" for this launch. */
  sendSavedKey: boolean;
  /** Save a pasted key in the Vault before launching. Off until the owner
   * ticks it: the Vault keeps one key per provider, so saving replaces one. */
  saveKey: boolean;
  walletType: "card" | "hermesos";
  /** Hermes custom OpenAI-compatible endpoint (custom_llm only). */
  baseUrl: string;
};

/** A saved template a draft starts from. */
export type LaunchDraftTemplate = { id: string; name: string | null };

/** Secret-free user-selected GitHub repository deployment state for github-app. */
export type LaunchGitHubDeployDraft = {
  sourceUrl: string;
  repoFullName: string;
  licenseSpdx: string | null;
  licenseName: string | null;
  licenseUrl: string;
  licenseCategory: GitHubLicenseCategory;
  licenseAccepted: boolean;
  detectionSource: GitHubDetectionSource;
  detectedFile: string | null;
  warnings: string[];
  runtime: GitHubDeployRuntime;
};

/** Identity and memory summary carried from a Personal Cloud Agent upgrade. */
export type LaunchDraftLiteHandoff = {
  liteAgentId: string;
  name: string;
  context: string;
  noteCount: number;
  sharedMemoryConnected: boolean;
};

/** A next step a correctable launch error can offer beside its message. */
export type LaunchErrorAction =
  | { kind: "open"; label: string; href: string };

export type LaunchDraft = {
  schemaVersion: typeof LAUNCH_DRAFT_SCHEMA_VERSION;
  launchRequestId: string;
  stage: LaunchStage;
  resourceKind: LaunchResourceKind | null;
  profileId: LaunchProfileId | null;
  name: string;
  resources: LaunchResources;
  windowsIsoVolume: string | null;
  windowsIsoEvidence: WindowsIsoEvidence | null;
  windowsIsoSource: WindowsIsoSource;
  windowsIsoDownload: WindowsIsoDownloadDraft | null;
  windowsRightsAttested: boolean;
  /** Codex's browser sidecar. Always false for profiles without one. */
  browser: boolean;
  /** "recommended" follows the plan-derived default until the owner chooses. */
  browserSource: "recommended" | "custom";
  /** The owner's own Codex size from before they turned the browser on and it
   * raised that size to the browser floor. Turning the browser off gives it
   * back while the raised size is unchanged. */
  browserRaisedFrom: LaunchResources | null;
  capacity: LaunchCapacityChoice;
  /** Used only while capacity is a DigitalOcean team. */
  digitalOcean: LaunchDigitalOceanChoice;
  modelAccess: LaunchModelAccess;
  /** Hermes: the owner ticked "Send my saved Honcho key to <name>'s
   * computer" for this launch. Never pre-ticked. */
  sendMemoryKey: boolean;
  /** The saved template this launch starts from, for the draft's profile.
   * Only its id and name: the server applies the rest at launch. */
  template: LaunchDraftTemplate | null;
  /** Personal cloud agent details carried over when upgrading via "Give it a computer". */
  liteHandoff?: LaunchDraftLiteHandoff | null;
  /** User-selected GitHub repo spec when profileId === "github-app". */
  githubDeploy?: LaunchGitHubDeployDraft | null;
  submittedDeployment: LaunchDeploymentSnapshot | null;
  /** When the first launch request was sent. Receipt-free lanes use it to
   * recognise the computer that request created. */
  submittedAt: string | null;
  launchState: LaunchState;
  result: LaunchResult | null;
  error: string | null;
  errorAction: LaunchErrorAction | null;
};

export const DEFAULT_MODEL_ACCESS: LaunchModelAccess = {
  mode: "native",
  source: "recommended",
  provider: "venice",
  model: "",
  keySource: "paste",
  vaultKeyId: null,
  sendSavedKey: false,
  saveKey: false,
  walletType: "card",
  baseUrl: "",
};

/** Where a runtime's launch request goes. Hermes (the "hermes" profile) keeps
 * its own instance lane; every other runtime, including Hermes as a Hivra
 * computer ("hermes-computer"), uses the Hivra agent launch. */
export type LaunchLane = "hivra-agent" | "hermes-instance" | "prepared-computer" | "windows-installer";

export type ProfileDetailEntry = {
  resourceKind: LaunchResourceKind;
  name: string;
  runtimeId: "codex" | "claude-code" | "hermes" | "openclaw" | "agent-zero" | "openbot" | "nuphos" | "aeon" | "deepseek-harness" | "linux-desktop" | "linux-terminal" | "github-app" | UniversalCatalogAppId;
  /** Compatibility evidence required from the exact selected launch target.
   * This is deliberately separate from the guest runtime sent at launch: a
   * generic Linux desktop adapter is not evidence of Windows capability. */
  placementRuntimeId: "codex" | "claude-code" | "hermes" | "openclaw" | "agent-zero" | "openbot" | "nuphos" | "aeon" | "deepseek-harness"
    | "catalog-app" | "linux-desktop" | "linux-server" | "linux-terminal" | "windows-installer";
  managedCapacity: "plan" | "entitlement-required" | "self-managed-only";
  /** Whether a server the owner connected can run it. Hermes runs on Hivra
   * Cloud only. */
  ownServer: boolean;
  lane: LaunchLane;
  /** The optional browser on its computer. "follows-destination" starts on
   * when the place it runs holds it; "opt-in" starts off until the owner
   * turns it on, as its setup form always did. */
  browser: "none" | "follows-destination" | "opt-in";
  /** "burst" reserves a size and may use more up to a maximum; "pinned"
   * always keeps its size and never uses more (the launch sends no maxima);
   * "fixed" has one size only. */
  sizing: "burst" | "pinned" | "fixed";
  recommended: LaunchResources;
  /** Selectable sizes; the journey hides those below the active floor. */
  cpuOptions: readonly number[];
  ramOptions: readonly number[];
};

const UNIVERSAL_PROFILE_DETAILS = Object.fromEntries(
  UNIVERSAL_CATALOG_MANIFESTS.map((manifest) => [
    manifest.id,
    {
      resourceKind: "agent" as const,
      name: manifest.name,
      runtimeId: manifest.id as UniversalCatalogAppId,
      placementRuntimeId: "catalog-app" as const,
      managedCapacity: "plan" as const,
      ownServer: true,
      lane: "hivra-agent" as const,
      browser: "none" as const,
      sizing: "pinned" as const,
      recommended: {
        cpu: manifest.recommended.cpu,
        ram: manifest.recommended.ram,
        maximumCpu: manifest.recommended.cpu,
        maximumRam: manifest.recommended.ram,
        source: "recommended" as const,
      },
      cpuOptions: manifest.cpuOptions,
      ramOptions: manifest.ramOptions,
    } satisfies ProfileDetailEntry,
  ]),
) as unknown as Record<UniversalCatalogAppId, ProfileDetailEntry>;

export const PROFILE_DETAILS: Record<LaunchProfileId, ProfileDetailEntry> = {
  codex: {
    resourceKind: "agent",
    name: "Codex",
    runtimeId: "codex",
    placementRuntimeId: "codex",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "follows-destination",
    sizing: "burst",
    recommended: { ...recommendedResourceEnvelope("codex"), source: "recommended" },
    // The lower sizes are reachable only with the browser sidecar off.
    cpuOptions: [0.5, 1, 1.5, 2, 4, 8],
    ramOptions: [1, 2, 3, 4, 8, 16],
  },
  "claude-code": {
    resourceKind: "agent",
    name: "Claude Code",
    runtimeId: "claude-code",
    placementRuntimeId: "claude-code",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "follows-destination",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("claude-code"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4, 8],
    ramOptions: [1, 2, 4, 8, 16],
  },
  hermes: {
    resourceKind: "agent",
    name: "Hermes",
    runtimeId: "hermes",
    placementRuntimeId: "hermes",
    managedCapacity: "plan",
    ownServer: false,
    lane: "hermes-instance",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("hermes"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4, 8],
    ramOptions: [1, 2, 4, 8, 16],
  },
  "hermes-computer": {
    resourceKind: "agent",
    name: "Hermes",
    runtimeId: "hermes",
    placementRuntimeId: "hermes",
    managedCapacity: "plan",
    // Hivra Cloud only for now: the install and its readiness are accepted
    // there first (Canary); a connected server or a computer in the owner's
    // own cloud comes after.
    ownServer: false,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("hermes-computer"), source: "recommended" },
    // Hermes's web UI is built on the computer at install: 1 CPU / 2 GB is the least that holds it.
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [2, 4, 8, 16],
  },
  openclaw: {
    resourceKind: "agent",
    name: "OpenClaw",
    runtimeId: "openclaw",
    placementRuntimeId: "openclaw",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "opt-in",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("openclaw", { browser: false }), source: "recommended" },
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [2, 4, 8, 16],
  },
  "agent-zero": {
    resourceKind: "agent",
    name: "Agent Zero",
    runtimeId: "agent-zero",
    placementRuntimeId: "agent-zero",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("agent-zero"), source: "recommended" },
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [2, 4, 8, 16],
  },
  openbot: {
    resourceKind: "agent",
    name: "OpenBot",
    runtimeId: "openbot",
    placementRuntimeId: "openbot",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("openbot"), source: "recommended" },
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [3, 4, 8, 16],
  },
  nuphos: {
    resourceKind: "agent",
    name: "Nuphos",
    runtimeId: "nuphos",
    placementRuntimeId: "nuphos",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("nuphos"), source: "recommended" },
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [3, 4, 8, 16],
  },
  aeon: {
    resourceKind: "agent",
    name: "Aeon",
    runtimeId: "aeon",
    placementRuntimeId: "aeon",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    // Aeon only hosts its dashboard here; its work runs on the owner's GitHub
    // Actions, so Hivra Cloud always gives it the same small computer.
    sizing: "fixed",
    recommended: { ...recommendedResourceEnvelope("aeon"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4],
    ramOptions: [1, 2, 4, 8],
  },
  "deepseek-harness": {
    resourceKind: "agent",
    name: "DeepSeek Harness",
    runtimeId: "deepseek-harness",
    placementRuntimeId: "deepseek-harness",
    managedCapacity: "plan",
    // Accepted only on Hivra's managed hosts: no connected server, no computer
    // in the owner's own cloud.
    ownServer: false,
    lane: "hivra-agent",
    browser: "none",
    // The size its acceptance ran at, always kept: the route accepts no maxima.
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("deepseek-harness"), source: "recommended" },
    cpuOptions: [2, 4, 8],
    ramOptions: [3, 4, 8, 16],
  },
  "ubuntu-desktop": {
    resourceKind: "computer",
    name: "Ubuntu Desktop",
    runtimeId: "linux-desktop",
    placementRuntimeId: "linux-desktop",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "burst",
    recommended: { ...recommendedResourceEnvelope("ubuntu-desktop"), source: "recommended" },
    cpuOptions: [2, 4, 8],
    ramOptions: [4, 8, 16],
  },
  "ubuntu-server": {
    resourceKind: "computer",
    name: "Linux computer",
    // Stored and launched as the linux-desktop type with the ubuntu-server
    // profile; only its provisioner kind and placement evidence are new.
    runtimeId: "linux-desktop",
    placementRuntimeId: "linux-server",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "burst",
    recommended: { ...recommendedResourceEnvelope("ubuntu-server"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4],
    ramOptions: [1, 2, 4, 8],
  },
  "linux-terminal": {
    resourceKind: "computer",
    name: "Linux Sandbox",
    runtimeId: "linux-terminal",
    placementRuntimeId: "linux-terminal",
    managedCapacity: "self-managed-only",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("linux-terminal"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4],
    ramOptions: [1, 2, 4, 8],
  },
  "claude-code-sandbox": {
    resourceKind: "computer",
    name: "Claude Code (sandbox)",
    runtimeId: "linux-terminal",
    placementRuntimeId: "linux-terminal",
    managedCapacity: "self-managed-only",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { ...recommendedResourceEnvelope("linux-terminal"), source: "recommended" },
    cpuOptions: [0.5, 1, 2, 4],
    ramOptions: [1, 2, 4, 8],
  },
  omarchy: {
    resourceKind: "computer",
    name: "Omarchy",
    runtimeId: "linux-desktop",
    placementRuntimeId: "linux-desktop",
    managedCapacity: "plan",
    ownServer: false,
    lane: "prepared-computer",
    browser: "none",
    sizing: "fixed",
    recommended: { ...recommendedResourceEnvelope("omarchy"), source: "recommended" },
    cpuOptions: [4],
    ramOptions: [8],
  },
  windows: {
    resourceKind: "computer",
    name: "Windows",
    runtimeId: "linux-desktop",
    placementRuntimeId: "windows-installer",
    // A future managed provider adapter must replace this with a real,
    // account-bound entitlement check. UI acknowledgement is never authority.
    managedCapacity: "entitlement-required",
    ownServer: true,
    lane: "windows-installer",
    browser: "none",
    sizing: "fixed",
    recommended: { ...recommendedResourceEnvelope("windows"), source: "recommended" },
    cpuOptions: [4],
    ramOptions: [8],
  },
  "github-app": {
    resourceKind: "agent",
    name: "GitHub App",
    runtimeId: "github-app",
    placementRuntimeId: "catalog-app",
    managedCapacity: "plan",
    ownServer: true,
    lane: "hivra-agent",
    browser: "none",
    sizing: "pinned",
    recommended: { cpu: 1, ram: 2, maximumCpu: 1, maximumRam: 2, source: "recommended" },
    cpuOptions: [1, 2, 4, 8],
    ramOptions: [2, 4, 8, 16],
  },
  ...UNIVERSAL_PROFILE_DETAILS,
};

/** The profiles a launch link, draft or tile may name. The native route
 * grammar mirrors this list. */
export const LAUNCH_PROFILE_IDS: readonly LaunchProfileId[] = [
  "claude-code", "codex", "hermes", "hermes-computer", "openclaw", "agent-zero", "openbot", "nuphos", "aeon", "deepseek-harness", "github-app",
  "ubuntu-desktop", "ubuntu-server", "linux-terminal", "claude-code-sandbox", "omarchy", "windows",
  ...UNIVERSAL_CATALOG_IDS,
];

/** Profiles that run on Hivra Cloud only, whatever else was chosen. Hermes has
 * its own instance lane; DeepSeek Harness and Hermes as a Hivra computer are
 * accepted only on Hivra's hosts so far. */
export function runsOnHivraCloudOnly(profileId: LaunchProfileId | null): boolean {
  return profileId !== null && (PROFILE_DETAILS[profileId].lane === "hermes-instance" || profileId === "deepseek-harness" || profileId === "hermes-computer");
}

/** Profiles whose computer can carry the optional browser. */
export function profileHasBrowser(profileId: LaunchProfileId | null): boolean {
  return profileId !== null && PROFILE_DETAILS[profileId].browser !== "none";
}

export function isLaunchProfileId(value: unknown): value is LaunchProfileId {
  return typeof value === "string" && (LAUNCH_PROFILE_IDS as readonly string[]).includes(value);
}

/** Launch names are 1-60 characters on every launch route. */
export const LAUNCH_NAME_MAX_LENGTH = 60;
/** The Hermes instance lane accepts names of at most 50 characters. */
export const HERMES_NAME_MAX_LENGTH = 50;
