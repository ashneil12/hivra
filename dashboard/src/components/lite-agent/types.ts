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
  agents: Array<{ id: string; name: string; createdAt: string }>;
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

export interface Agent {
  id: string;
  name: string;
  persona: string;
  usesOwnKey: boolean;
  ownKeyModel: string | null;
  sharedMemoryConnected?: boolean;
  sharedMemoryBackend?: "gbrain" | "hivra_pg" | "memory_worker" | null;
  compute?: {
    canUseHomeComputer: boolean;
    canUseCloudSandbox: boolean;
    targets: ComputeTarget[];
  };
  channels?: {
    telegramConnected: boolean;
    whatsappConnected: boolean;
    discordConnected?: boolean;
    webhookConnected?: boolean;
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
  result: string | null;
}

export interface ScheduleItem {
  id: string;
  title: string;
  prompt: string;
  intervalMinutes: number;
  channel: "web" | "telegram" | "discord" | "webhook";
  enabled: boolean;
  nextRunAt: number;
  lastRunAt: number | null;
}

export interface Message {
  id: number | string;
  role: "user" | "assistant";
  content: string;
  bubbles?: string[];
  createdAt?: string;
  animate?: boolean;
}

export type DrawerTab = "agent" | "channels" | "checkins" | "credits";

const API = "/api/lite-agents";

export const ERRORS: Record<string, string> = {
  daily_limit: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits or your own key in Settings.",
  starter_daily_cap_reached: "You hit today's starter pace limit. It resets tomorrow, or add Hivra credits in Billing or your own key in Settings.",
  cron_daily_limit: "You used all of today's check-ins. They reset tomorrow.",
  model_unavailable: "The model didn't answer. Nothing was counted, so try again in a moment.",
  own_key_failed: "Your own model key didn't answer. Check it in Settings.",
  own_key_required: "Add your own model key in Settings before choosing it here.",
  inference_selection_required: "Choose how to run this chat before sending.",
  invalid_managed_request: "Keep this message under 1,000 characters.",
  managed_credits_required: "Your Hivra credit balance is too low for this reply. Add credits in Billing or switch to your own key.",
  managed_request_already_used: "That message already went through. Check the thread before sending again.",
  managed_reply_failed: "No reply came back just now. Check the thread and try again.",
  no_model_configured: "Cloud replies aren't switched on here yet. Add your own key in Settings to start chatting.",
  not_configured: "Cloud replies aren't switched on here yet.",
  agent_limit: "You've reached the agent limit for your current plan.",
  session_limit: "This agent has reached its chat limit. Delete an old chat to start a fresh one.",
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
  "Help me plan today in 3 bullet points",
  "Remember how I like to work and communicate",
  "Let's set up a quick morning check-in",
] as const;

export async function liteApi<T>(method: string, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const code = typeof data?.error === "string" ? data.error : "unknown";
    const error = new Error(ERRORS[code] ?? "Something went wrong. Try again.") as Error & { code?: string; data?: unknown };
    error.code = code;
    error.data = data;
    throw error;
  }
  return data as T;
}

export function formatUsdFromMicro(microUsd: number): string {
  const flooredCents = Math.floor(Math.max(0, microUsd) / 10_000);
  return `$${(flooredCents / 100).toFixed(2)}`;
}
