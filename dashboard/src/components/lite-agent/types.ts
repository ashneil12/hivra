import type {
  LiteByokProviderId,
  LiteByokProviderPreset,
  LiteByokVaultKeySummary,
  LiteByokWire,
} from "@/lib/lite-agents/byok-presets";
import type { AgentVibe } from "@/lib/lite-agents/vibes";

export type { AgentVibe };

export interface Allowance {
  day: string;
  used: number;
  limit: number;
}

export interface EntitlementSummary {
  tier: "paid" | "starter" | "builder" | null;
  maxAgents: number;
  dailyCronQuota: number;
  veniceBoostActive: boolean;
  managedVeniceAvailableMicroUsd: number;
  starterAllowance: {
    claimed: boolean;
    remainingMicroUsd: number;
    remainingDailyMicroUsd?: number;
  };
}

export interface Me {
  agents: Array<{ id: string; name: string; avatarUrl?: string | null; createdAt: string }>;
  allowance: Allowance;
  limits: { maxAgents: number; maxSessions: number };
  modelsConfigured: boolean;
  entitlement?: EntitlementSummary;
}

export interface ComputeTarget {
  id: string;
  kind: "home_computer" | "gvisor_sandbox" | "cloud_computer";
  name: string;
  label?: string;
  online: boolean;
  status?: string;
}

export type ProactiveMode = "on" | "quiet" | "off";

export type CheckOutcome =
  | "unchanged"
  | "silent"
  | "pinged"
  | "stopped_mid_check"
  | "baseline"
  | "error";

export type WatchSourceKind = "github_releases" | "github_file" | "github_commits" | "url";

export interface WatchLink {
  label: string;
  url: string;
}

export interface WatchCheckEntry {
  checkedAt: number;
  outcome: CheckOutcome;
  changed: boolean;
  reason: string | null;
  links?: WatchLink[];
}

export interface WatchItem {
  id: string;
  title: string;
  what: string;
  sourceKind: WatchSourceKind;
  sourceUrl: string;
  sourceLabel: string;
  compareUrl: string | null;
  compareLabel: string | null;
  pingCriteria: string;
  originSessionId: string | null;
  channel: ScheduleChannel;
  intervalMinutes: number;
  enabled: boolean;
  nextRunAt: number;
  lastCheckedAt: number | null;
  lastOutcome: CheckOutcome | null;
  lastOutcomeReason: string | null;
  lastPingedAt: number | null;
  lastPingReason: string | null;
  lastPingLinks: WatchLink[];
  recentChecks: WatchCheckEntry[];
  createdAt: string;
  updatedAt: string;
}

export interface WatchLimits {
  maxActive: number;
  minIntervalMinutes: number;
}

export interface ProactiveStatus {
  lastCheckedAt: number | null;
  lastOutcome: CheckOutcome | null;
  lastOutcomeReason: string | null;
  lastPingedAt: number | null;
  lastPingReason: string | null;
}

export type MessageAction =
  | { type: "quick_replies"; options: string[] }
  | {
      type: "connect_app";
      slug: string;
      label: string;
      status: "not_connected" | "connected" | "needs_composio_key";
      reason?: string;
    }
  | {
      type: "connect_channel";
      channel: "telegram" | "whatsapp" | "discord" | "push";
      label: string;
      reason?: string;
    }
  | {
      type: "suggest_watch";
      title: string;
      what: string;
      sourceUrl: string;
      sourceLabel?: string;
      compareUrl?: string;
      compareLabel?: string;
      pingCriteria: string;
      intervalMinutes?: number;
      reason?: string;
    };

export type MessageAttachment =
  | { kind: "image"; name: string; mimeType: string; dataUrl: string; sizeBytes?: number }
  | { kind: "text"; name: string; mimeType: string; textContent: string; sizeBytes?: number };

export interface Agent {
  id: string;
  name: string;
  avatarUrl?: string | null;
  vibe?: AgentVibe;
  persona: string;
  usesOwnKey: boolean;
  ownKeyModel: string | null;
  ownKeyProvider?: LiteByokProviderId | null;
  ownKeyWire?: LiteByokWire | null;
  ownKeyBaseUrl?: string | null;
  ownKeyPreview?: string | null;
  ownKeyVaultId?: string | null;
  ownKeyVaultStale?: boolean;
  ownKeyAllowSearch?: boolean;
  modelProvider?: "managed" | "codex";
  preferredModel?: string | null;
  proactiveMode?: ProactiveMode;
  proactiveStatus?: ProactiveStatus;
  sharedMemoryConnected?: boolean;
  sharedMemoryBackend?: "gbrain" | "hivra_pg" | "memory_worker" | null;
  compute?: {
    canUseHomeComputer: boolean;
    canUseCloudSandbox: boolean;
    targets: ComputeTarget[];
  };
  channels?: {
    telegramConnected: boolean;
    telegramBotUsername?: string | null;
    whatsappConnected: boolean;
    discordConnected?: boolean;
    webhookConnected?: boolean;
  };
  webhookUrls?: {
    telegram: string;
    whatsapp: string;
    discord: string;
    webhook: string;
  };
  notes: Array<{ id: number; text: string }>;
  sessions: Array<{ id: string; title: string; updatedAt: string }>;
}

export interface BackgroundTask {
  id: string;
  sessionId: string;
  title: string;
  status: "queued" | "running" | "awaiting_approval" | "completed" | "failed" | "cancelled";
  approvalSummary: string | null;
  approvalKind?: "home_cua" | "home_exec" | "agent" | null;
  approvalTargetId?: string | null;
  progressText?: string | null;
  previewImageUrl?: string | null;
  result: string | null;
}

export interface CuaGrant {
  targetId: string;
  sessionId: string;
  expiresAt: string;
  remainingMs: number;
}

export type ScheduleChannel = "web" | "push" | "telegram" | "whatsapp" | "discord" | "webhook";

export interface ScheduleItem {
  id: string;
  title: string;
  prompt: string;
  intervalMinutes: number;
  channel: ScheduleChannel;
  enabled: boolean;
  nextRunAt: number;
  lastRunAt: number | null;
  originSessionId?: string | null;
  lastOutcome?: CheckOutcome | null;
  lastOutcomeReason?: string | null;
  lastPingedAt?: number | null;
  lastPingReason?: string | null;
}

export interface Message {
  id: number | string;
  role: "user" | "assistant";
  content: string;
  bubbles?: string[];
  attachments?: MessageAttachment[];
  actions?: MessageAction[];
  createdAt?: string;
  animate?: boolean;
  initialVisibleCount?: number;
}

export type DrawerTab = "agent" | "apps" | "channels" | "checkins" | "credits";

export interface LiteManagedModelOption {
  id: string;
  label: string;
  group: "starter" | "frontier" | "more";
  starterIncluded: boolean;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  contextWindow: number;
  privacy: "private" | "anonymized" | "e2ee_private";
}

export interface LiteCodexModelOption {
  id: string;
  label: string;
  badge?: string;
  summary?: string;
}

export interface LiteModelsCatalogResponse {
  managedDefaultModel: string;
  managedModels: LiteManagedModelOption[];
  managedPricingSource?: string;
  codex: {
    connected: boolean;
    needsReconnect?: boolean;
    defaultModel: string;
    models: LiteCodexModelOption[];
    source: "live" | "curated";
  };
  byok?: {
    presets: LiteByokProviderPreset[];
    vaultKeys: LiteByokVaultKeySummary[];
  };
}

export interface EnsureSandboxResponse {
  ok: boolean;
  status?: "ready" | "provisioning";
  created?: boolean;
  target?: ComputeTarget;
  message?: string;
  code?: string;
  error?: string;
}

const API = "/api/lite-agents";

export const ERRORS: Record<string, string> = {
  daily_limit: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits or your own key in Settings.",
  starter_daily_cap_reached: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits in Billing or your own key in Settings.",
  cron_daily_limit: "You used all of today's check-ins. They reset tomorrow.",
  model_unavailable: "The model didn't answer. Nothing was counted, so try again in a moment.",
  own_key_failed: "Your own model key didn't answer. Check it in Settings.",
  own_key_required: "Add your own model key in Settings before choosing it here.",
  own_key_auth_failed: "Your model provider rejected this API key. Check that it's active in Settings → Credits.",
  own_key_quota_exceeded: "Your model provider reported no remaining credits or a rate limit. Top up there or switch models.",
  own_key_model_not_found: "That model ID wasn't found on your provider. Pick another model in Settings → Credits.",
  own_key_bad_request: "Your model provider rejected this request (this model may not support images or tools). Try another model in Settings.",
  own_key_base_url_invalid: "Enter a valid https:// provider base URL.",
  own_key_base_url_unsafe: "Provider URL must be a public https:// host on port 443 (no localhost or private network addresses).",
  own_key_provider_invalid: "Choose a supported model provider.",
  own_key_model_invalid: "Enter a valid model ID.",
  own_key_api_key_invalid: "Check that your API key matches the selected provider format.",
  own_key_verify_failed: "Couldn't verify that API key with the provider. Double-check the URL and key, then try again.",
  vault_key_not_found: "That saved key is no longer in your Hivra Vault. Paste a new key or pick another one.",
  vault_unavailable: "Could not read your Hivra Vault right now. Try again in a moment.",
  inference_selection_required: "Choose how to run this chat before sending.",
  invalid_managed_request: "Keep this message under 1,000 characters.",
  managed_credits_required: "Your Hivra credit balance is too low for this reply. Add credits in Billing or switch to your own key.",
  managed_request_already_used: "That message already went through. Check the thread before sending again.",
  managed_reply_failed: "No reply came back just now. Check the thread and try again.",
  no_model_configured: "Cloud replies aren't switched on here yet. Add your own key in Settings to start chatting.",
  not_configured: "Cloud replies aren't switched on here yet.",
  agent_limit: "You've reached the agent limit for your current plan.",
  session_limit: "This agent has reached its chat limit. Delete an old chat to start a fresh one.",
  avatar_invalid: "Choose a PNG, JPEG, WebP, or GIF image for your agent's photo.",
  vibe_invalid: "Choose a valid personality vibe.",
  proactive_mode_invalid: "Choose On, Quiet, or Off for proactive nudges.",
  codex_auth_required: "Sign in with ChatGPT in Settings → Credits before chatting with ChatGPT models.",
  codex_reauth_required: "Your ChatGPT session expired. Reconnect in Settings → Credits to keep using GPT-6.2.",
  codex_rate_limited: "Your ChatGPT plan hit a temporary rate limit. Wait a moment or switch models in Settings.",
  codex_reply_failed: "ChatGPT didn't answer just now. Try again in a moment.",
  invalid_model: "That model isn't available right now. Pick another model in Settings.",
  model_provider_invalid: "Choose a valid model source.",
  preferred_model_invalid: "Choose a valid model.",
  attachment_invalid: "One of your attachments couldn't be read. Try a smaller image or text file.",
  too_many_attachments: "You can attach up to 4 files per message.",
  body_too_large: "That upload is too large. Try smaller images or fewer files.",
  telegram_bot_token_invalid: "That doesn't look like a BotFather token (expected 123456:ABC...).",
  telegram_webhook_secret_invalid: "Telegram webhook secret must be at least 16 characters.",
  telegram_webhook_failed: "Could not register that Telegram bot token. Double-check the token from @BotFather and try again.",
  whatsapp_phone_id_invalid: "Enter your Meta Phone Number ID.",
  whatsapp_access_token_invalid: "Enter your WhatsApp Cloud API access token.",
  whatsapp_app_secret_invalid: "Meta App Secret must be at least 16 characters.",
  whatsapp_verify_token_invalid: "Verify token must be at least 8 characters.",
  discord_webhook_secret_invalid: "Discord webhook secret must be at least 16 characters.",
  webhook_secret_invalid: "Webhook secret must be at least 16 characters.",
  webhook_outbound_url_invalid: "Outbound webhook URL must start with https://.",
  schedule_interval_invalid: "Choose a valid check-in schedule interval.",
  schedule_limit: "You've reached the maximum number of check-ins for this agent.",
  watch_limit: "You've reached your active watch limit. Pause an existing watch or upgrade to add more.",
  watch_source_invalid: "Enter a GitHub owner/repo (like owner/repo) or a public https:// URL to watch.",
  watch_compare_invalid: "Compare target must be a GitHub owner/repo or a public https:// URL.",
  watch_interval_invalid: "Choose a valid watch frequency.",
  watch_interval_too_short: "Your current plan checks watches once a day (every 24h).",
  watch_not_found: "That watch no longer exists.",
  name_too_long: "Keep the agent name under 60 characters.",
  persona_too_long: "Keep personality instructions under 4,000 characters.",
  content_too_long: "Keep each message under 8,000 characters.",
  worker_unreachable: "Couldn't reach your agent. Try again in a moment.",
};

export const CHECKIN_PRESETS = [
  {
    title: "Morning brief",
    prompt: "Check what you remember about my current goals and send me a short, crisp 3-point plan for today.",
    intervalMinutes: 1440,
  },
  {
    title: "Midday check-in",
    prompt: "Ask me one quick question about my main priority today and help me clear whatever is blocking it.",
    intervalMinutes: 1440,
  },
  {
    title: "Evening wrap",
    prompt: "Help me close out today in 60 seconds: ask what got done and what should move to tomorrow.",
    intervalMinutes: 1440,
  },
] as const;

export const STARTER_PROMPTS = [
  "Get to know me and knock out my first quick win",
  "Plan my top 3 priorities for today",
  "Set up a quick daily morning check-in",
] as const;

export async function liteApi<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: { signal?: AbortSignal },
): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof data?.error === "string" ? data.error : "unknown";
    const fallbackMessage =
      typeof data?.error === "string" && data.error.includes(" ")
        ? data.error
        : "Something went wrong. Try again.";
    const detailMessage =
      code === "own_key_api_key_invalid" && typeof data?.detail === "string" && data.detail.trim()
        ? data.detail.trim()
        : null;
    const error = new Error(detailMessage ?? ERRORS[code] ?? fallbackMessage) as Error & { code?: string; data?: unknown };
    error.code = code;
    error.data = data;
    throw error;
  }
  return data as T;
}

function buildLiteApiError(data: Record<string, unknown> | null | undefined): Error & { code?: string; data?: unknown } {
  const code = typeof data?.error === "string" ? data.error : "unknown";
  const fallbackMessage =
    typeof data?.error === "string" && data.error.includes(" ")
      ? data.error
      : "Something went wrong. Try again.";
  const detailMessage =
    code === "own_key_api_key_invalid" && typeof data?.detail === "string" && data.detail.trim()
      ? data.detail.trim()
      : null;
  const error = new Error(detailMessage ?? ERRORS[code] ?? fallbackMessage) as Error & {
    code?: string;
    data?: unknown;
  };
  error.code = code;
  error.data = data ?? {};
  return error;
}

export interface LiteSendResponse {
  reply: Message;
  allowance: Allowance | null;
  billing?: {
    starterAllowance?: { claimed: boolean; remainingMicroUsd: number; remainingDailyMicroUsd?: number };
    managedVeniceAvailableMicroUsd?: number;
  };
}

export async function liteApiStream<T>(
  path: string,
  body: Record<string, unknown>,
  handlers: {
    onDelta?: (delta: string) => void;
    onReset?: () => void;
    onBubble?: (message: Message) => void;
  },
  options?: { signal?: AbortSignal },
): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "text/event-stream",
    },
    body: JSON.stringify({ ...body, stream: true }),
    cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
  });

  const contentType = (
    typeof response.headers?.get === "function" ? (response.headers.get("content-type") ?? "") : ""
  ).toLowerCase();
  if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
    const data = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw buildLiteApiError(data);
    return data as T;
  }

  const reader = response.body.getReader();
  const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder() : null;
  let utf8Pending: number[] = [];
  const decodeChunk = (value: Uint8Array | undefined, stream: boolean): string => {
    if (decoder) return value ? decoder.decode(value, { stream }) : decoder.decode();
    const bytes = value ? [...utf8Pending, ...Array.from(value)] : [...utf8Pending];
    utf8Pending = [];
    let out = "";
    let i = 0;
    while (i < bytes.length) {
      const b0 = bytes[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
        i += 1;
      } else if ((b0 & 0xe0) === 0xc0) {
        if (i + 1 >= bytes.length) {
          if (stream) utf8Pending = bytes.slice(i);
          else out += "\uFFFD";
          break;
        }
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f));
        i += 2;
      } else if ((b0 & 0xf0) === 0xe0) {
        if (i + 2 >= bytes.length) {
          if (stream) utf8Pending = bytes.slice(i);
          else out += "\uFFFD";
          break;
        }
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f));
        i += 3;
      } else if ((b0 & 0xf8) === 0xf0) {
        if (i + 3 >= bytes.length) {
          if (stream) utf8Pending = bytes.slice(i);
          else out += "\uFFFD";
          break;
        }
        const cp =
          ((b0 & 0x07) << 18) |
          ((bytes[i + 1] & 0x3f) << 12) |
          ((bytes[i + 2] & 0x3f) << 6) |
          (bytes[i + 3] & 0x3f);
        out += String.fromCodePoint(cp);
        i += 4;
      } else {
        out += "\uFFFD";
        i += 1;
      }
    }
    return out;
  };
  let buffer = "";
  let currentEvent = "message";
  let dataLines: string[] = [];
  let donePayload: T | null = null;
  let streamError: (Error & { code?: string; data?: unknown }) | null = null;

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = "message";
      return;
    }
    const raw = dataLines.join("\n").trim();
    const evt = currentEvent;
    currentEvent = "message";
    dataLines = [];
    if (!raw) return;
    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(raw);
      if (!json || typeof json !== "object" || Array.isArray(json)) return;
      parsed = json as Record<string, unknown>;
    } catch {
      return;
    }

    if (evt === "delta") {
      if (typeof parsed.delta === "string" && parsed.delta) {
        handlers.onDelta?.(parsed.delta);
      }
    } else if (evt === "reset") {
      handlers.onReset?.();
    } else if (evt === "bubble") {
      if (parsed.message && typeof parsed.message === "object") {
        handlers.onBubble?.(parsed.message as Message);
      }
    } else if (evt === "done") {
      donePayload = parsed as T;
    } else if (evt === "error") {
      streamError = buildLiteApiError(parsed);
    }
  };

  const processLine = (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") flushEvent();
    else if (line.startsWith("event:")) currentEvent = line.slice(6).trim() || "message";
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      buffer += decodeChunk(value, true);
      let nl = buffer.indexOf("\n");
      while (nl !== -1) {
        processLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
      }
    }
    const tail = decodeChunk(undefined, false);
    if (tail) buffer += tail;
    if (buffer.length > 0) processLine(buffer);
    flushEvent();
  } finally {
    reader.releaseLock();
  }

  if (streamError) throw streamError;
  if (donePayload === null) {
    throw buildLiteApiError({ error: "managed_reply_failed" });
  }
  return donePayload;
}

export function resolveByokApiError(
  data: { code?: unknown; error?: unknown; detail?: unknown } | null | undefined,
  fallback: string,
): string {
  const code =
    typeof data?.code === "string" && data.code.trim()
      ? data.code.trim()
      : typeof data?.error === "string" && data.error.trim() && !data.error.includes(" ")
        ? data.error.trim()
        : null;
  if (code === "own_key_api_key_invalid" && typeof data?.detail === "string" && data.detail.trim()) {
    return data.detail.trim();
  }
  if (typeof data?.error === "string" && data.error.trim().includes(" ")) {
    return data.error.trim();
  }
  if (code && ERRORS[code]) {
    return ERRORS[code];
  }
  if (typeof data?.detail === "string" && data.detail.trim().includes(" ")) {
    return data.detail.trim();
  }
  return fallback;
}

export function formatUsdFromMicro(microUsd: number): string {
  const flooredCents = Math.floor(Math.max(0, microUsd) / 10_000);
  return `$${(flooredCents / 100).toFixed(2)}`;
}

export function safeExternalHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function defaultWatchLimitsForTier(
  tier: EntitlementSummary["tier"] | undefined,
): WatchLimits {
  return tier === "paid" || tier === "builder"
    ? { maxActive: 10, minIntervalMinutes: 60 }
    : { maxActive: 1, minIntervalMinutes: 1440 };
}
