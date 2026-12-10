export type LiteByokWire = "openai" | "anthropic";

export type LiteByokProviderId =
  | "anthropic"
  | "openai"
  | "openrouter"
  | "gemini"
  | "venice"
  | "deepseek"
  | "xai"
  | "groq"
  | "custom";

export interface LiteByokModelOption {
  id: string;
  label: string;
  badge?: string;
}

export interface LiteByokProviderPreset {
  id: LiteByokProviderId;
  label: string;
  wire: LiteByokWire;
  baseUrl: string;
  keyPlaceholder: string;
  consoleUrl: string | null;
  defaultModel: string;
  models: readonly LiteByokModelOption[];
}

export interface LiteByokVaultKeySummary {
  id: string;
  providerId: Exclude<LiteByokProviderId, "custom">;
  name: string;
  keyPreview: string;
  updatedAt: string | null;
}

export const LITE_BYOK_PROVIDER_PRESETS: readonly LiteByokProviderPreset[] = [
  {
    id: "anthropic",
    label: "Anthropic",
    wire: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    keyPlaceholder: "sk-ant-api03-...",
    consoleUrl: "https://console.anthropic.com/settings/keys",
    defaultModel: "claude-sonnet-5-5",
    models: [
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", badge: "Recommended" },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", badge: "Flagship" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", badge: "Fast" },
      { id: "claude-fable-5-2", label: "Claude Fable 5.2" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-7", label: "Claude Opus 4.7" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    wire: "openai",
    baseUrl: "https://api.openai.com/v1",
    keyPlaceholder: "sk-proj-...",
    consoleUrl: "https://platform.openai.com/api-keys",
    defaultModel: "gpt-6.1-sol",
    models: [
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol", badge: "Recommended" },
      { id: "gpt-6-astra", label: "GPT-6 Astra", badge: "Flagship" },
      { id: "gpt-6.1-terra", label: "GPT-6.1 Terra", badge: "Vision" },
      { id: "gpt-6-luna", label: "GPT-6 Luna", badge: "Fast" },
      { id: "gpt-5.4", label: "GPT-5.4" },
      { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
      { id: "gpt-4.1", label: "GPT-4.1" },
      { id: "o3", label: "o3", badge: "Reasoning" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    wire: "openai",
    baseUrl: "https://openrouter.ai/api/v1",
    keyPlaceholder: "sk-or-v1-...",
    consoleUrl: "https://openrouter.ai/keys",
    defaultModel: "anthropic/claude-sonnet-5.5",
    models: [
      { id: "anthropic/claude-sonnet-5.5", label: "Claude Sonnet 5.5", badge: "Recommended" },
      { id: "anthropic/claude-opus-5.5", label: "Claude Opus 5.5", badge: "Flagship" },
      { id: "google/gemini-4-carbon", label: "Gemini 4 Carbon" },
      { id: "google/gemini-3.8-flash", label: "Gemini 3.8 Flash", badge: "Fast" },
      { id: "openai/gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "deepseek/deepseek-v4-pro", label: "DeepSeek V4 Pro", badge: "Value" },
      { id: "x-ai/grok-4.7", label: "Grok 4.7" },
      { id: "anthropic/claude-sonnet-4.6", label: "Claude Sonnet 4.6" },
    ],
  },
  {
    id: "gemini",
    label: "Google Gemini",
    wire: "openai",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    keyPlaceholder: "AIza...",
    consoleUrl: "https://aistudio.google.com/apikey",
    defaultModel: "gemini-4-argon",
    models: [
      { id: "gemini-4-argon", label: "Gemini 4 Argon", badge: "Recommended" },
      { id: "gemini-4-carbon", label: "Gemini 4 Carbon", badge: "Flagship" },
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash", badge: "Fast" },
      { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro (Preview)" },
      { id: "gemini-3-flash-preview", label: "Gemini 3 Flash (Preview)" },
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
    ],
  },
  {
    id: "venice",
    label: "Venice",
    wire: "openai",
    baseUrl: "https://api.venice.ai/api/v1",
    keyPlaceholder: "Venice API key",
    consoleUrl: "https://venice.ai/settings/api",
    defaultModel: "deepseek-v4-1-flash",
    models: [
      { id: "deepseek-v4-1-flash", label: "DeepSeek V4.1 Flash", badge: "Fast" },
      { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
      { id: "claude-opus-4-8", label: "Claude Opus 4.8" },
      { id: "qwen3-vl-235b-a22b", label: "Qwen3 VL 235B", badge: "Vision" },
    ],
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    wire: "openai",
    baseUrl: "https://api.deepseek.com/v1",
    keyPlaceholder: "sk-...",
    consoleUrl: "https://platform.deepseek.com/api_keys",
    defaultModel: "deepseek-v4-pro",
    models: [
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", badge: "Recommended" },
      { id: "deepseek-flash", label: "DeepSeek V4.1 Flash", badge: "Fast" },
      { id: "deepseek-chat", label: "DeepSeek Chat" },
      { id: "deepseek-reasoner", label: "DeepSeek Reasoner", badge: "Reasoning" },
    ],
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    wire: "openai",
    baseUrl: "https://api.x.ai/v1",
    keyPlaceholder: "xai-...",
    consoleUrl: "https://console.x.ai/",
    defaultModel: "grok-4-20",
    models: [
      { id: "grok-4-20", label: "Grok 4.20", badge: "Recommended" },
      { id: "grok-4-1-fast", label: "Grok 4.1 Fast", badge: "Fast" },
    ],
  },
  {
    id: "groq",
    label: "Groq",
    wire: "openai",
    baseUrl: "https://api.groq.com/openai/v1",
    keyPlaceholder: "gsk_...",
    consoleUrl: "https://console.groq.com/keys",
    defaultModel: "llama-3.3-70b-versatile",
    models: [
      { id: "llama-3.3-70b-versatile", label: "Llama 3.3 70B", badge: "Fast" },
      { id: "qwen/qwen3-32b", label: "Qwen3 32B" },
    ],
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible",
    wire: "openai",
    baseUrl: "",
    keyPlaceholder: "Provider API key",
    consoleUrl: null,
    defaultModel: "",
    models: [],
  },
] as const;

const PRESET_LOOKUP = new Map<LiteByokProviderId, LiteByokProviderPreset>(
  LITE_BYOK_PROVIDER_PRESETS.map((p) => [p.id, p]),
);

export function getByokProviderPreset(raw: unknown): LiteByokProviderPreset | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.trim().toLowerCase() as LiteByokProviderId;
  return PRESET_LOOKUP.get(normalized) ?? null;
}

export function isNamedByokProvider(providerId: string | null | undefined): boolean {
  const preset = getByokProviderPreset(providerId);
  return Boolean(preset && preset.id !== "custom");
}

export function formatByokProviderLabel(providerId: string | null | undefined): string {
  const preset = getByokProviderPreset(providerId);
  if (preset && preset.id !== "custom") return preset.label;
  return "Custom provider";
}
