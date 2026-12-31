import {
  createAgent,
  findHivraLaunchReceipt,
  HivraLaunchCorrectableError,
  HivraLaunchInProgressError,
  HivraLaunchRejectedError,
  listAgentsResult,
  type CreateAgentInput,
  type HivraAgent,
} from "@/lib/hivra/agent-api";
import type { AgentDeploymentDestination } from "@/lib/hivra/agent-placement";
import { launchManagedSession, ManagedSessionApiError } from "@/lib/hivra/managed-session-client";
import { DIGITALOCEAN_HARNESS_LABELS } from "@/lib/hivra/managed-session-contracts";
import type { DeploymentTargetDto, DigitalOceanDeploymentTargetDto } from "@/lib/infrastructure/contracts";
import { isCatalogAppId } from "@/lib/hivra/catalog-manifests/ids";
import { GitHubDeploySpecSchema } from "@/lib/hivra/github-deploy";
import { buildInfrastructureSetupHref } from "@/lib/hivra/launch-navigation";
import { getAgent as getCatalogAgent } from "@/lib/hivra/agent-catalog";
import { getFingerprintRequestId } from "@/lib/abuse/client-fingerprint";
import { getApiErrorMessage } from "@/lib/billing/card-required";
import { HOSTED_COMPUTE_REQUIRES_PLAN_CODE } from "@/lib/billing/hosted-compute";
import { buildPostDeployDestination } from "@/lib/welcome-deploy";
import {
  DEFAULT_MODEL_ACCESS,
  PROFILE_DETAILS,
  type LaunchDeploymentSnapshot,
  type LaunchDraft,
  type LaunchErrorAction,
  type LaunchModelAccess,
  type LaunchProfileId,
} from "./contracts";
import {
  creditsAvailableMicroUsd,
  creditsWallet,
  effectiveModel,
  effectiveProvider,
  providerName,
  requiresSavedKey,
  type CreditsBalance,
  type SavedModelKey,
} from "./model-access";
import {
  codexModelRequest,
  dashboardAgentRequest,
  hermesInstanceRequest,
  nativeCliAgentRequest,
  type HermesModelChoice,
} from "./runtime-requests";
import {
  digitalOceanHarnessFor,
  digitalOceanLaunchRequest,
  digitalOceanLaunchVaultKeyId,
  effectiveDigitalOceanModelMode,
} from "./digitalocean-launch";
import { GvisorRecheckError, gvisorNeedsRecheck, recheckGvisorForLaunch } from "./gvisor-launch-recheck";

type ReceiptBearingCreateInput = CreateAgentInput & { launchRequestId: string };

/** What a launch returns: the new computer's id, name and status. */
export type LaunchResult = { id: string; name: string; status: string };

// Bound how long the UI observes the receipt, independently of how long
// provisioning can run. Reaching this limit does not resubmit the POST.
const RECEIPT_RECONCILIATION_MS = 195_000;
const RECEIPT_POLL_MS = 750;
/** A computer counts as this launch's only when it was created after the
 * request was sent, allowing for a server clock slightly behind the browser. */
const CLOCK_SKEW_MS = 120_000;

/** The last thing Hivra reported about a launch in flight. Only observed
 * facts: the moment the request was sent, then any receipt phase read back. */
export type LaunchObservation =
  | { kind: "checking-host"; at: number }
  | { kind: "sent"; at: number }
  | { kind: "receipt"; phase: string; at: number }
  | { kind: "waiting-for-room"; since: number; at: number };

export type LaunchSubmitOptions = {
  /** A previous submission of this same request may already have been accepted. */
  resumingUncertain?: boolean;
  /** A key typed into this page for this launch. Never stored. */
  apiKey?: string | null;
  /** Saved Vault keys (never the keys themselves), for Hermes' memory key. */
  savedKeys?: readonly SavedModelKey[];
  /** The credit balance Hivra last read, so credits bill the funded wallet. */
  balance?: CreditsBalance;
  /** A pasted key the owner asked to save was saved: the draft can refer to
   * it from now on instead of needing the key again. */
  onKeySaved?: (vaultKeyId: string, saved: SavedModelKey) => void;
  onObserved?: (observation: LaunchObservation) => void;
  /** The DigitalOcean team a DigitalOcean launch runs on, as Launch last read it. */
  digitalOceanTarget?: DigitalOceanDeploymentTargetDto | null;
  /** The connected server a self-managed launch runs on, as Launch last read it. */
  selfManagedTarget?: DeploymentTargetDto | null;
  /** When explicitly true, excludes this agent from Shared Memory auto-join. */
  sharedMemoryOptOut?: boolean;
};

/** A correctable rejection that also offers a next step. */
export class LaunchCorrectableError extends HivraLaunchCorrectableError {
  constructor(message: string, status: number, code: string | null, readonly action: LaunchErrorAction | null) {
    super(message, status, code);
    this.name = "LaunchCorrectableError";
  }
}

/** What resuming a launch whose answer was lost does. "resend": the request
 * carries a stable ID the server records (or claims one prepared computer),
 * so sending it again can never start a second computer. "observe": its lane
 * takes no such ID, so Hivra only looks for the computer the first request
 * created and never sends it again. */
export function launchResumeModeFor(draft: Pick<LaunchDraft, "profileId" | "capacity">): "resend" | "observe" {
  // DigitalOcean records the launch request ID and answers a repeat with the
  // agent the first request created, for every harness.
  if (draft.capacity.mode === "digitalocean") return "resend";
  return draft.profileId ? launchResumeMode(draft.profileId) : "resend";
}

export function launchResumeMode(profileId: LaunchProfileId): "resend" | "observe" {
  return profileId === "claude-code" || profileId === "hermes" || profileId === "hermes-computer" || profileId === "openclaw"
    || profileId === "agent-zero" || profileId === "openbot" || profileId === "nuphos" || profileId === "aeon" || profileId === "deepseek-harness"
    || isCatalogAppId(profileId)
    ? "observe"
    : "resend";
}

// When every server is out of room the launch is refused before anything is
// created, so the same request can be sent again safely. The page keeps it
// in line and sends it again until a server has room, instead of an error.
export const SERVERS_FULL_RETRY_MS = 30_000;
export const SERVERS_FULL_WAIT_LIMIT_MS = 30 * 60_000;

export function isServersFullLaunchError(error: unknown): boolean {
  return error instanceof HivraLaunchCorrectableError && error.code === "servers_full";
}

export async function waitForRoom<T>(
  send: () => Promise<T>,
  onObserved?: LaunchSubmitOptions["onObserved"],
  timing: { retryMs?: number; limitMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<T> {
  const now = timing.now ?? Date.now;
  const sleep = timing.sleep ?? pause;
  const retryMs = timing.retryMs ?? SERVERS_FULL_RETRY_MS;
  const limitMs = timing.limitMs ?? SERVERS_FULL_WAIT_LIMIT_MS;
  let since: number | null = null;
  for (;;) {
    try {
      return await send();
    } catch (error) {
      if (!isServersFullLaunchError(error)) throw error;
      since ??= now();
      if (now() - since >= limitMs) throw error;
      onObserved?.({ kind: "waiting-for-room", since, at: now() });
      await sleep(retryMs);
    }
  }
}

function submitWithReceipt(
  input: ReceiptBearingCreateInput,
  options: LaunchSubmitOptions,
): Promise<HivraAgent> {
  return waitForRoom(() => submitWithReceiptOnce(input, options), options.onObserved);
}

function submitObserved(input: CreateAgentInput, draft: LaunchDraft, options: LaunchSubmitOptions): Promise<LaunchResult> {
  return waitForRoom(() => submitObservedOnce(input, draft, options), options.onObserved);
}

function pause(milliseconds: number): Promise<void> {
  return new Promise(resolve => window.setTimeout(resolve, milliseconds));
}

/** Either the POST or its durable owner-bound receipt can confirm acceptance
 * first. The observation deadline stops receipt reads, not the provisioning
 * POST; it never sends another create request. */
async function submitWithReceiptOnce(
  input: ReceiptBearingCreateInput,
  { onObserved, resumingUncertain }: LaunchSubmitOptions,
): Promise<HivraAgent> {
  const observation = new AbortController();
  const neverSettles = new Promise<never>(() => {});
  let uncertain: { error: unknown } | null = null;
  onObserved?.({ kind: "sent", at: Date.now() });
  const submission = createAgent(input).catch(error => {
    // A replay can be rate-limited before the server looks up the original request.
    if (resumingUncertain && error instanceof HivraLaunchCorrectableError && error.status === 429) {
      uncertain = { error: new HivraLaunchInProgressError(input.launchRequestId) };
      return neverSettles;
    }
    if (error instanceof HivraLaunchRejectedError || error instanceof HivraLaunchCorrectableError) throw error;
    uncertain = { error };
    return neverSettles;
  });

  const observeReceipt = async (): Promise<HivraAgent> => {
    while (!observation.signal.aborted) {
      try {
        const receipt = await findHivraLaunchReceipt(input.launchRequestId, observation.signal);
        if (observation.signal.aborted) break;
        if (receipt?.state === "accepted") return receipt.agent;
        if (receipt?.state === "reconciling") onObserved?.({ kind: "receipt", phase: receipt.phase, at: Date.now() });
      } catch (error) {
        if (error instanceof HivraLaunchRejectedError) throw error;
        // A missing or unreadable receipt doesn't prove the launch failed.
      }
      if (!observation.signal.aborted) await pause(RECEIPT_POLL_MS);
    }
    return neverSettles;
  };

  let timer: number | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = window.setTimeout(() => {
      reject(uncertain ? uncertain.error : new HivraLaunchInProgressError(
        input.launchRequestId,
        "The launch is still being confirmed. Resume this same saved request instead of starting another computer.",
      ));
    }, RECEIPT_RECONCILIATION_MS);
  });
  try {
    return await Promise.race([submission, observeReceipt(), deadline]);
  } finally {
    window.clearTimeout(timer);
    observation.abort();
  }
}

/** A Hivra agent launch started from a saved template names it; the server
 * applies the template's identity and skills under the fields sent here. */
function withTemplate<T extends CreateAgentInput>(input: T, draft: LaunchDraft): T {
  return draft.template ? { ...input, templateId: draft.template.id } : input;
}

function withLiteHandoff<T extends CreateAgentInput>(input: T, draft: LaunchDraft): T {
  const context = draft.liteHandoff?.context?.trim();
  if (!context || input.context) return input;
  return { ...input, context };
}

/** Attaches `sharedMemoryOptOut: true` only when the owner explicitly opted
 * this agent out at launch, leaving all other payloads untouched. */
function withSharedMemoryOptOut<T extends object>(
  input: T,
  options: LaunchSubmitOptions,
): T {
  return options.sharedMemoryOptOut === true ? { ...input, sharedMemoryOptOut: true } : input;
}

/** A draft's model choice; drafts from before it existed sign in natively. */
function accessOf(draft: LaunchDraft): LaunchModelAccess {
  return draft.modelAccess ?? DEFAULT_MODEL_ACCESS;
}

function createdSince(createdAt: unknown, submittedAt: string | null): boolean {
  if (!submittedAt) return false;
  const created = typeof createdAt === "string" ? Date.parse(createdAt) : NaN;
  const sent = Date.parse(submittedAt);
  return Number.isFinite(created) && Number.isFinite(sent) && created >= sent - CLOCK_SKEW_MS;
}

/** The agent a receipt-free launch created, found by its exact name and
 * runtime among agents created since the request was sent. Null when there
 * is none; an unreadable list throws, because it proves nothing either way. */
async function findObservedAgent(draft: LaunchDraft): Promise<LaunchResult | null> {
  if (!draft.profileId) return null;
  const { agents, error } = await listAgentsResult();
  if (error) throw new Error(error);
  const runtime = PROFILE_DETAILS[draft.profileId].runtimeId;
  const wanted = draft.name.trim();
  const found = agents
    .filter(agent => agent.type === runtime && agent.name.trim() === wanted && agent.status !== "deleted"
      && createdSince(agent.created_at, draft.submittedAt))
    .sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)))[0];
  if (!found) return null;
  if (found.status === "error") {
    throw new HivraLaunchCorrectableError(found.error || "The computer was created but its setup stopped.", 409, "launch_partial", found.id);
  }
  return { id: found.id, name: found.name, status: found.status };
}

/** The Hermes agent this launch created: exact name, created since the
 * request was sent, and still coming up or running (never a failed one). */
async function findObservedHermes(draft: LaunchDraft): Promise<LaunchResult | null> {
  const response = await fetch("/api/instances", { cache: "no-store", credentials: "same-origin" });
  const body = await response.json().catch(() => null) as { success?: boolean; data?: Array<Record<string, unknown>> } | null;
  if (!response.ok || !Array.isArray(body?.data)) throw new Error("Your agents couldn't be checked right now.");
  const wanted = draft.name.trim();
  const found = body.data
    .filter(instance => {
      const status = String(instance.status ?? "");
      const lifecycle = String(instance.lifecycle_state ?? "");
      const live = status === "provisioning" || status === "running" || lifecycle === "provisioning" || lifecycle === "active";
      return live && String(instance.name ?? "").trim() === wanted && typeof instance.id === "string"
        && createdSince(instance.created_at, draft.submittedAt);
    })
    .sort((a, b) => Date.parse(String(b.created_at)) - Date.parse(String(a.created_at)))[0];
  return found ? { id: String(found.id), name: String(found.name ?? wanted), status: String(found.status ?? "provisioning") } : null;
}

/** Posts a request that carries no receipt. A lost or failed response is
 * followed by one look for the computer it created; the request is never
 * sent again. */
async function submitObservedOnce(input: CreateAgentInput, draft: LaunchDraft, options: LaunchSubmitOptions): Promise<LaunchResult> {
  options.onObserved?.({ kind: "sent", at: Date.now() });
  try {
    return await createAgent(input);
  } catch (error) {
    if (error instanceof HivraLaunchCorrectableError || error instanceof HivraLaunchRejectedError) throw error;
    const found = await findObservedAgent(draft).catch(() => null);
    if (found) return found;
    throw new HivraLaunchInProgressError(
      draft.launchRequestId,
      error instanceof Error && error.message
        ? `${error.message}. Hivra couldn't confirm whether the computer was created.`
        : "Hivra couldn't confirm whether the computer was created.",
    );
  }
}

async function saveKeyToVault(provider: string, key: string, name = providerName(provider)): Promise<string | null> {
  try {
    const response = await fetch("/api/vault", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ name, provider, key: key.trim() }),
    });
    const body = await response.json().catch(() => null) as { success?: boolean; data?: { id?: unknown } } | null;
    return body?.success && typeof body.data?.id === "string" ? body.data.id : null;
  } catch {
    // Saving is a convenience; the launch goes ahead with the pasted key.
    return null;
  }
}

/** The short preview the Vault keeps, so a key saved from a launch can be
 * told apart later without the key itself. */
function keyPreview(key: string): string {
  return key.length <= 8 ? `${key.slice(0, 4)}...` : `${key.slice(0, 6)}...${key.slice(-4)}`;
}

/** The key this launch uses: the saved Vault key the owner confirmed, or the
 * pasted one (saved to the Vault first when the owner asked). */
async function launchKey(draft: LaunchDraft, options: LaunchSubmitOptions): Promise<{ vaultKeyId: string } | { apiKey: string }> {
  const profileId = draft.profileId!;
  const access = accessOf(draft);
  if (access.keySource === "saved" || requiresSavedKey(profileId, access)) {
    if (!access.vaultKeyId || !access.sendSavedKey) {
      throw new HivraLaunchCorrectableError("Confirm that your saved key can be sent to this agent's computer.", 400, "model_key_consent");
    }
    return { vaultKeyId: access.vaultKeyId };
  }
  const pasted = options.apiKey?.trim() ?? "";
  if (!pasted) throw new HivraLaunchCorrectableError("Paste your API key again to launch. It isn't kept in this browser.", 400, "model_key_missing");
  if (access.saveKey) {
    const provider = effectiveProvider(profileId, access);
    const saved = await saveKeyToVault(provider, pasted);
    if (saved) {
      options.onKeySaved?.(saved, { id: saved, provider, name: providerName(provider), key_preview: keyPreview(pasted) });
      return { vaultKeyId: saved };
    }
  }
  return { apiKey: pasted };
}

/** The owner's saved Honcho key, which gives Hermes long-term memory. */
export function savedMemoryKey(savedKeys: readonly SavedModelKey[] | undefined): SavedModelKey | null {
  return savedKeys?.find(key => key.provider.toLowerCase() === "honcho") ?? null;
}

async function submitHermes(draft: LaunchDraft, options: LaunchSubmitOptions): Promise<LaunchResult> {
  const access = accessOf(draft);
  const balance = options.balance ?? { state: "unknown" };
  let model: HermesModelChoice;
  if (access.mode === "native") model = { kind: "unconfigured" };
  else if (access.mode === "credits") {
    model = { kind: "managed", model: effectiveModel("hermes", access), walletType: creditsWallet(access, balance) };
  } else {
    const key = await launchKey(draft, options);
    model = {
      kind: "key",
      provider: effectiveProvider("hermes", access),
      model: effectiveModel("hermes", access),
      ...("vaultKeyId" in key ? { vaultKeyId: key.vaultKeyId } : { apiKey: key.apiKey }),
      baseUrl: access.baseUrl,
    };
  }
  const liteContext = draft.liteHandoff?.context?.trim();
  const body = withSharedMemoryOptOut(hermesInstanceRequest({
    name: draft.name,
    model,
    ...(liteContext ? { systemPrompt: liteContext } : {}),
    // Sent only when the owner confirmed it for this launch.
    honcho: { vaultKeyId: draft.sendMemoryKey ? savedMemoryKey(options.savedKeys)?.id ?? null : null },
    fingerprintRequestId: await getFingerprintRequestId(),
    cpu: draft.resources.cpu,
    ramGb: draft.resources.ram,
  }), options);
  options.onObserved?.({ kind: "sent", at: Date.now() });
  let response: Response;
  let payload: Record<string, unknown> | null;
  try {
    response = await fetch("/api/instances", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify(body),
    });
    payload = await response.json().catch(() => null) as Record<string, unknown> | null;
  } catch {
    // The Hermes launch is synchronous and can outlive the connection. Look
    // for what it created instead of reporting a failure it may not be.
    const found = await findObservedHermes(draft).catch(() => null);
    if (found) return found;
    throw new HivraLaunchInProgressError(draft.launchRequestId, "The connection closed before Hivra answered.");
  }
  const data = payload?.data as { id?: unknown; name?: unknown; status?: unknown } | undefined;
  if (payload?.success === true && typeof data?.id === "string") {
    return { id: data.id, name: typeof data.name === "string" ? data.name : draft.name.trim(), status: typeof data.status === "string" ? data.status : "provisioning" };
  }
  if (payload?.reason === "plan_required" || payload?.failureType === HOSTED_COMPUTE_REQUIRES_PLAN_CODE) {
    // A Hivra-run computer needs a plan. There is no card check to offer.
    throw new LaunchCorrectableError(
      "Hermes on Hivra Cloud needs a paid plan. Choose a plan, or run Hermes on your own connected server for $0.",
      response.status,
      HOSTED_COMPUTE_REQUIRES_PLAN_CODE,
      { kind: "open", label: "Choose a plan", href: "/dashboard/billing?tab=plans" },
    );
  }
  const message = getApiErrorMessage(payload, `Launch failed (${response.status})`);
  if (response.status >= 400 && response.status < 500) {
    const existing = typeof payload?.existingInstanceId === "string" ? payload.existingInstanceId : null;
    throw new LaunchCorrectableError(
      message,
      response.status,
      typeof payload?.code === "string" ? payload.code : null,
      existing ? { kind: "open", label: "Open your agent", href: `/dashboard/instances/${encodeURIComponent(existing)}` } : null,
    );
  }
  // A failure reported after the computer was already created (a slow host,
  // or a step after creation) still leaves the agent booting.
  const found = await findObservedHermes(draft).catch(() => null);
  if (found) return found;
  // A gateway timeout (the platform cutting off this long request) or a page
  // that is not JSON says nothing about whether the agent was created. Keep the
  // draft in the "check again" flow so a retry cannot start a second Hermes.
  if (payload === null || response.status === 502 || response.status === 503 || response.status === 504) {
    throw new HivraLaunchInProgressError(draft.launchRequestId, "Hivra didn't get a clear answer in time. Your agent may still be starting.");
  }
  throw new HivraLaunchRejectedError(message, response.status, typeof payload?.failureType === "string" ? payload.failureType : null);
}

async function submitCodex(draft: LaunchDraft, deployment: AgentDeploymentDestination, options: LaunchSubmitOptions): Promise<LaunchResult> {
  const access = accessOf(draft);
  const shared = {
    name: draft.name.trim(),
    cpu: draft.resources.cpu,
    ram: draft.resources.ram,
    maximumCpu: draft.resources.maximumCpu,
    maximumRam: draft.resources.maximumRam,
    // Same flag the legacy welcome launch sends; false keeps Codex at its base floor.
    browser: draft.browser,
    deployment,
    launchRequestId: draft.launchRequestId,
  };
  if (access.mode === "native") {
    return submitWithReceipt(withSharedMemoryOptOut(withLiteHandoff(withTemplate({ type: "codex", ...shared }, draft), draft), options), options);
  }
  const model = effectiveModel("codex", access);
  const llm = access.mode === "credits"
    ? { mode: "managed" as const, model, walletType: creditsWallet(access, options.balance ?? { state: "unknown" }) }
    : { mode: "byok" as const, model, ...(await launchKey(draft, options)) };
  return submitWithReceipt(withSharedMemoryOptOut(withLiteHandoff(withTemplate(codexModelRequest({ ...shared, llm }), draft), draft), options), options);
}

/** The key a DigitalOcean launch sends: the saved Vault key the owner
 * confirmed, or the pasted one, saved to the Vault first when they asked
 * (only a provider key: the Vault holds no DigitalOcean model access key). */
async function digitalOceanKey(draft: LaunchDraft, options: LaunchSubmitOptions): Promise<string | { vaultKeyId: string }> {
  const vaultKeyId = digitalOceanLaunchVaultKeyId(draft);
  if (vaultKeyId) return { vaultKeyId };
  const pasted = options.apiKey?.trim() ?? "";
  const harness = digitalOceanHarnessFor(draft.profileId);
  const provider = harness ? DIGITALOCEAN_HARNESS_LABELS[harness].vaultProvider : null;
  if (!pasted || !harness || !provider || !draft.digitalOcean.saveKey
    || effectiveDigitalOceanModelMode(harness, draft.digitalOcean) !== "vendor") return pasted;
  // Named as the Vault page names these providers, not as a model list does.
  const name = DIGITALOCEAN_HARNESS_LABELS[harness].vendorKey ?? providerName(provider);
  const saved = await saveKeyToVault(provider, pasted, name);
  if (!saved) return pasted;
  options.onKeySaved?.(saved, { id: saved, provider, name, key_preview: keyPreview(pasted) });
  return { vaultKeyId: saved };
}

/** A DigitalOcean sandbox on the owner's own team. DigitalOcean bills it; a
 * refusal DigitalOcean or Hivra can explain is correctable in Review. */
async function submitDigitalOcean(
  draft: LaunchDraft,
  deployment: { connectionId: string; targetId: string },
  options: LaunchSubmitOptions,
): Promise<LaunchResult> {
  const target = options.digitalOceanTarget;
  if (!target || target.id !== deployment.targetId || target.connectionId !== deployment.connectionId) {
    throw new HivraLaunchCorrectableError("That DigitalOcean team isn't available any more. Choose where it runs again.", 409, "digitalocean_target_changed");
  }
  try {
    const session = await launchManagedSession(digitalOceanLaunchRequest(draft, deployment, target, await digitalOceanKey(draft, options)));
    return { id: session.agentId, name: session.name, status: session.status };
  } catch (error) {
    if (error instanceof ManagedSessionApiError && error.status >= 400 && error.status < 500) {
      throw new HivraLaunchCorrectableError(error.message, error.status, error.code);
    }
    throw error;
  }
}

export async function submitLaunchDraft(
  draft: LaunchDraft,
  snapshot: LaunchDeploymentSnapshot,
  options: LaunchSubmitOptions = {},
): Promise<LaunchResult> {
  if (!draft.profileId || !draft.name.trim()) throw new Error("Launch draft is incomplete.");
  if (snapshot.mode === "digitalocean") return submitDigitalOcean(draft, snapshot, options);
  const deployment: AgentDeploymentDestination = snapshot;
  const profileId = draft.profileId;
  if (profileId === "omarchy") {
    if (deployment.mode !== "hivra-managed") {
      throw new HivraLaunchCorrectableError("This prepared computer currently runs on Hivra Cloud.", 409, "prepared_managed_only");
    }
    const response = await fetch("/api/hivra/prepared-computers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ profile: profileId, name: draft.name.trim() }),
    });
    let payload: { success?: boolean; error?: string; code?: string; data?: { agent?: HivraAgent } } | null = null;
    try { payload = await response.json(); } catch { /* handled below */ }
    if (!response.ok || payload?.success !== true || !payload.data?.agent) {
      // A prepared-computer refusal never starts a new reservation.
      if (payload?.code === "prepared_profile_unavailable") {
        throw new HivraLaunchRejectedError(
          "Omarchy is not available on this site. Choose another computer.",
          response.status,
          payload.code,
        );
      }
      const message = payload?.error || `Computer launch failed (${response.status})`;
      if (response.status >= 400 && response.status < 500) throw new HivraLaunchCorrectableError(message, response.status);
      throw new Error(message);
    }
    return payload.data.agent;
  }
  if (profileId === "windows" && deployment.mode === "hivra-managed") {
    throw new HivraLaunchCorrectableError(
      "Hivra Cloud is unavailable for Windows without a real managed entitlement.",
      409,
      "managed_windows_entitlement_required",
    );
  }
  if (profileId === "windows") {
    if (deployment.mode !== "self-managed" || !draft.windowsIsoVolume || !draft.windowsIsoEvidence || !draft.windowsRightsAttested) {
      throw new HivraLaunchCorrectableError("Choose a customer-owned ISO and confirm your Windows installation rights.", 400, "windows_setup_incomplete");
    }
    const response = await fetch("/api/hivra/windows/launch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({
        connectionId: deployment.connectionId,
        targetId: deployment.targetId,
        expectedConnectionRevision: deployment.expectedConnectionRevision,
        launchRequestId: draft.launchRequestId,
        name: draft.name.trim(),
        isoVolume: draft.windowsIsoVolume,
        mediaEvidence: draft.windowsIsoEvidence,
        mediaSource: draft.windowsIsoSource,
        cpu: draft.resources.cpu,
        ram: draft.resources.ram,
        diskGb: 64,
        rightsAttested: true,
        termsVersion: "windows-byo-iso-v1",
      }),
    });
    let payload: { success?: boolean; error?: string; code?: string; data?: { agent?: HivraAgent } } | null = null;
    try { payload = await response.json(); } catch { /* handled below */ }
    if (!response.ok || payload?.success !== true || !payload.data?.agent) {
      const message = payload?.error || `Windows setup failed (${response.status})`;
      if (payload?.code === "provision_uncertain" || response.status >= 500) {
        throw new HivraLaunchInProgressError(draft.launchRequestId, message);
      }
      throw new HivraLaunchCorrectableError(message, response.status, payload?.code);
    }
    return payload.data.agent;
  }
  if (profileId === "linux-terminal" || profileId === "claude-code-sandbox") {
    if (deployment.mode === "self-managed") {
      const host = options.selfManagedTarget?.id === deployment.targetId ? options.selfManagedTarget : null;
      if (gvisorNeedsRecheck(host, Date.now())) {
        options.onObserved?.({ kind: "checking-host", at: Date.now() });
        try {
          await recheckGvisorForLaunch(host);
        } catch (error) {
          if (!(error instanceof GvisorRecheckError)) throw error;
          throw new LaunchCorrectableError(error.message, error.status, "gvisor_recheck_failed", {
            kind: "open",
            label: "Check it in Capacity",
            href: buildInfrastructureSetupHref("linux-terminal", { unified: true }),
          });
        }
      }
    }
    return submitWithReceipt({
      type: "linux-terminal",
      computerProfile: "linux-terminal",
      ...(profileId === "claude-code-sandbox" ? { gvisorWorkload: "claude-terminal" as const } : {}),
      name: draft.name.trim(),
      cpu: draft.resources.cpu,
      ram: draft.resources.ram,
      maximumCpu: draft.resources.maximumCpu ?? draft.resources.cpu,
      maximumRam: draft.resources.maximumRam ?? draft.resources.ram,
      browser: false,
      deployment,
      launchRequestId: draft.launchRequestId,
    }, options);
  }
  if (profileId === "ubuntu-desktop" || profileId === "ubuntu-server") {
    // Both are stored as the linux-desktop type; the profile tells the route
    // which one to build, and the route chooses the provisioner kind.
    return submitWithReceipt({
      type: "linux-desktop",
      computerProfile: profileId,
      name: draft.name.trim(),
      cpu: draft.resources.cpu,
      ram: draft.resources.ram,
      maximumCpu: draft.resources.maximumCpu,
      maximumRam: draft.resources.maximumRam,
      browser: false,
      deployment,
      launchRequestId: draft.launchRequestId,
    }, options);
  }
  if (profileId === "codex") return submitCodex(draft, deployment, options);
  if (profileId === "hermes") {
    return deployment.mode === "hivra-managed"
      ? submitHermes(draft, options)
      : submitHermesOnHivraAgent(draft, deployment, options);
  }
  if (profileId === "deepseek-harness") {
    const deepseekAccess = accessOf(draft);
    const model = effectiveModel("deepseek-harness", deepseekAccess);
    const base = { type: "deepseek-harness" as const, name: draft.name.trim(), cpu: draft.resources.cpu, ram: draft.resources.ram, browser: false, deployment };
    if (deepseekAccess.mode === "credits") {
      const balance = options.balance ?? { state: "unknown" };
      if (deployment.mode === "self-managed") {
        const available = creditsAvailableMicroUsd(deepseekAccess, balance);
        if (available !== null && available <= 0) {
          throw new HivraLaunchCorrectableError(
            "Use your own Venice API key on your own server ($0), or add Hivra credits first.",
            400,
            "deepseek_self_managed_credits_required",
          );
        }
      }
      const walletType = creditsWallet(deepseekAccess, balance);
      return submitObserved(withSharedMemoryOptOut(withLiteHandoff(dashboardAgentRequest({
        ...base, credits: { walletType }, llm: { provider: "venice", mode: "managed", model, walletType },
      }), draft), options), draft, options);
    }
    if (deepseekAccess.mode !== "api-key") {
      throw new HivraLaunchCorrectableError("Choose Hivra credits or your Venice API key for DeepSeek Harness.", 400, "model_access_required");
    }
    return submitObserved(withSharedMemoryOptOut(withLiteHandoff(dashboardAgentRequest({
      ...base, credits: null, llm: { provider: "venice", mode: "byok", model, ...(await launchKey(draft, options)) },
    }), draft), options), draft, options);
  }
  if (profileId === "hermes-computer") return submitHermesOnHivraAgent(draft, deployment, options);
  if (profileId === "claude-code") {
    const claudeAccess = accessOf(draft);
    return submitObserved(withSharedMemoryOptOut(withLiteHandoff(withTemplate(nativeCliAgentRequest({
      type: "claude-code",
      name: draft.name.trim(),
      cpu: draft.resources.cpu,
      ram: draft.resources.ram,
      browser: draft.browser,
      deployment,
      credits: claudeAccess.mode === "credits"
        ? {
            walletType: creditsWallet(claudeAccess, options.balance ?? { state: "unknown" }),
            model: effectiveModel("claude-code", claudeAccess),
          }
        : null,
    }), draft), draft), options), draft, options);
  }
  if (profileId === "github-app") {
    const githubDraft = draft.githubDeploy;
    const parsedSpec = GitHubDeploySpecSchema.safeParse(
      githubDraft
        ? {
            sourceUrl: githubDraft.sourceUrl,
            repoFullName: githubDraft.repoFullName,
            licenseSpdx: githubDraft.licenseSpdx,
            licenseCategory: githubDraft.licenseCategory,
            licenseAccepted: githubDraft.licenseAccepted,
            runtime: githubDraft.runtime,
          }
        : null,
    );
    if (!parsedSpec.success) {
      throw new HivraLaunchCorrectableError(
        "Confirm the upstream repository settings and license before launching.",
        400,
        "github_deploy_incomplete",
      );
    }
    return submitObserved(dashboardAgentRequest({
      type: "github-app",
      name: draft.name.trim(),
      cpu: draft.resources.cpu,
      ram: draft.resources.ram,
      browser: false,
      credits: null,
      deployment,
      githubDeploySpec: parsedSpec.data,
    }), draft, options);
  }
  // OpenClaw, Agent Zero, OpenBot, Nuphos and Aeon, as their setup form launched them.
  const access = accessOf(draft);
  const credits = access.mode === "credits"
    ? { walletType: creditsWallet(access, options.balance ?? { state: "unknown" }) }
    : null;
  return submitObserved(withSharedMemoryOptOut(withLiteHandoff(withTemplate(dashboardAgentRequest({
    type: profileId,
    name: draft.name.trim(),
    cpu: draft.resources.cpu,
    ram: draft.resources.ram,
    browser: profileId === "openclaw" && draft.browser,
    credits,
    deployment,
  }), draft), draft), options), draft, options);
}

async function submitHermesOnHivraAgent(
  draft: LaunchDraft,
  deployment: AgentDeploymentDestination,
  options: LaunchSubmitOptions,
): Promise<LaunchResult> {
  const hermesAccess = accessOf(draft);
  const balance = options.balance ?? { state: "unknown" };
  const model = hermesAccess.model.trim() || effectiveModel("hermes-computer", hermesAccess);
  const base = { type: "hermes" as const, name: draft.name.trim(), cpu: draft.resources.cpu, ram: draft.resources.ram, browser: false, deployment };
  if (hermesAccess.mode === "credits") {
    if (deployment.mode === "self-managed") {
      const available = creditsAvailableMicroUsd(hermesAccess, balance);
      if (available !== null && available <= 0) {
        throw new HivraLaunchCorrectableError(
          "Use your own Venice API key or set up a model inside Hermes on your own server ($0), or add Hivra credits first.",
          400,
          "hermes_self_managed_credits_required",
        );
      }
    }
    const walletType = creditsWallet(hermesAccess, balance);
    return submitObserved(withSharedMemoryOptOut(withLiteHandoff(withTemplate(dashboardAgentRequest({
      ...base, credits: { walletType }, llm: { provider: "venice", mode: "managed", model, walletType },
    }), draft), draft), options), draft, options);
  }
  if (hermesAccess.mode === "api-key") {
    if (draft.profileId === "hermes" && effectiveProvider("hermes", hermesAccess) !== "venice") {
      throw new HivraLaunchCorrectableError(
        "On your own server, choose Venice for launch-time API key setup or choose native setup to connect another provider inside Hermes after it opens.",
        400,
        "hermes_self_managed_provider_unsupported",
      );
    }
    return submitObserved(withSharedMemoryOptOut(withLiteHandoff(withTemplate(dashboardAgentRequest({
      ...base, credits: null, llm: { provider: "venice", mode: "byok", model, ...(await launchKey(draft, options)) },
    }), draft), draft), options), draft, options);
  }
  return submitObserved(withSharedMemoryOptOut(withLiteHandoff(withTemplate(dashboardAgentRequest({
    ...base, credits: null,
  }), draft), draft), options), draft, options);
}

/** Looks, without sending anything, for the computer a launch whose answer
 * was lost created. Null means it isn't visible (yet). */
export async function reconcileLaunchDraft(draft: LaunchDraft): Promise<LaunchResult | null> {
  // A DigitalOcean launch is resumed by sending the same request again.
  if (!draft.profileId || draft.capacity.mode === "digitalocean") return null;
  if (launchResumeMode(draft.profileId) === "resend") {
    const receipt = await findHivraLaunchReceipt(draft.launchRequestId);
    return receipt?.state === "accepted" ? receipt.agent : null;
  }
  const hermesSelfManaged = draft.profileId === "hermes"
    && (draft.submittedDeployment ? draft.submittedDeployment.mode === "self-managed" : draft.capacity.mode === "self-managed");
  return draft.profileId === "hermes" && !hermesSelfManaged ? findObservedHermes(draft) : findObservedAgent(draft);
}

/** Where a launched agent or computer opens: each runtime's own surface. */
export function launchResultHref(draft: LaunchDraft, agentId: string): string {
  const id = encodeURIComponent(agentId);
  // A DigitalOcean agent opens its own chat and files.
  if (draft.capacity.mode === "digitalocean") return `/dashboard/agent/${id}`;
  const hermesSelfManaged = draft.profileId === "hermes"
    && (draft.submittedDeployment ? draft.submittedDeployment.mode === "self-managed" : draft.capacity.mode === "self-managed");
  if (draft.profileId === "hermes" && !hermesSelfManaged) {
    return buildPostDeployDestination({
      instanceId: agentId,
      providerId: accessOf(draft).mode === "native" ? undefined : effectiveProvider("hermes", accessOf(draft)),
      webUseGateway: false,
      imageGenUseGateway: false,
      ttsUseGateway: false,
      browserUseGateway: false,
      welcome: true,
    });
  }
  if (draft.profileId === "linux-terminal" || draft.profileId === "claude-code-sandbox") return `/dashboard/agent/${id}?tab=manage`;
  // A Linux computer has no desktop; it opens on its files.
  if (draft.profileId === "ubuntu-server") return `/dashboard/agent/${id}?tab=files`;
  if (draft.profileId && PROFILE_DETAILS[draft.profileId].resourceKind === "computer") {
    // The launch operation installs the desktop. Opening its result must not
    // request a second installation (or bypass explicit preparation holds).
    return `/dashboard/agent/${id}?tab=desktop`;
  }
  // A Codex model key is delivered after the computer is ready; its Settings
  // show that delivery and anything it needs.
  if (draft.profileId === "codex" && accessOf(draft).mode !== "native") {
    return `/dashboard/agent/${id}?welcome=1&tab=manage&section=model#model-settings`;
  }
  // Dashboard agents open their own dashboard; CLI agents their terminal.
  const surface = draft.profileId ? getCatalogAgent(PROFILE_DETAILS[draft.profileId].runtimeId)?.surface : undefined;
  return `/dashboard/agent/${id}?welcome=1&tab=${surface === "dashboard" ? "aeon" : "terminal"}`;
}

/** Every agent shows its outcome in the journey (Setting up, then Ready);
 * computers open their own surface straight away. */
export function opensOnAcceptance(profileId: LaunchProfileId | null): boolean {
  return !holdsForReadiness(profileId);
}

/** Agent launches wait in the journey until the agent can answer. */
export function holdsForReadiness(profileId: LaunchProfileId | null): boolean {
  return profileId !== null && PROFILE_DETAILS[profileId].resourceKind === "agent";
}

/** Agents whose first screen is the Hivra chat, so the ready button says Start chatting. */
export function opensInHivraChat(profileId: LaunchProfileId | null): boolean {
  return profileId === "claude-code" || profileId === "codex" || profileId === "hermes" || profileId === "hermes-computer";
}

/** As opensOnAcceptance, for this launch: an agent on DigitalOcean opens its
 * DigitalOcean chat, never the Hivra Cloud workspace wait. */
export function opensOnAcceptanceFor(draft: Pick<LaunchDraft, "profileId" | "capacity">): boolean {
  return draft.capacity.mode === "digitalocean" || opensOnAcceptance(draft.profileId);
}
