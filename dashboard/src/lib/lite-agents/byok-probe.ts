import type {
  LiteByokModelOption,
  LiteByokProviderId,
  LiteByokProviderPreset,
} from "./byok-presets";

const MAX_RETURNED_MODELS = 60;

const OPENAI_MAX_COMPLETION_RE = /^(?:o[134](?:$|[-.])|gpt-[56](?:$|[-.]))/i;
const GEMINI_THINKING_RE = /^gemini-(?:2\.5|[3-9]\d*)(?:$|[-.])/i;

export function shouldUseOpenAiMaxCompletionTokens(model: string): boolean {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  return OPENAI_MAX_COMPLETION_RE.test(base);
}

export function resolveOpenAiProbeOptions(
  providerId: LiteByokProviderId,
  model: string,
): { tokenCap: number; reasoningEffort?: "low" } {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  if (providerId === "gemini" && GEMINI_THINKING_RE.test(base)) {
    return { tokenCap: 16, reasoningEffort: "low" };
  }
  if (providerId === "openai" && OPENAI_MAX_COMPLETION_RE.test(base)) {
    return { tokenCap: 16, reasoningEffort: "low" };
  }
  if (
    providerId === "deepseek" &&
    (base === "deepseek-reasoner" || base.startsWith("deepseek-r1") || base.startsWith("deepseek-v4-pro"))
  ) {
    return { tokenCap: 16 };
  }
  if (
    (providerId === "openrouter" || providerId === "xai" || providerId === "venice") &&
    (GEMINI_THINKING_RE.test(base) ||
      OPENAI_MAX_COMPLETION_RE.test(base) ||
      base === "deepseek-reasoner" ||
      base.startsWith("deepseek-r1") ||
      base.startsWith("deepseek-v4-pro") ||
      /^grok-4(?:$|[.-])/.test(base) ||
      isAlwaysOnThinkingAnthropicModel(base))
  ) {
    return { tokenCap: 16 };
  }
  return { tokenCap: 1 };
}

const ANTHROPIC_VERSION_RE =
  /^claude-(?:(opus|sonnet|haiku|fable|mythos)-)?(\d{1,2})(?:[-.](\d{1,2})(?!\d))?(?:$|[-.\[@:])/i;
const ANTHROPIC_NEXTGEN_FAMILY_RE = /^claude-(fable|mythos)(?:$|[-.\[@:])/i;

export function isAlwaysOnThinkingAnthropicModel(model: string): boolean {
  const lower = model.trim().toLowerCase();
  const base = lower.includes("/") ? lower.slice(lower.lastIndexOf("/") + 1) : lower;
  const match = ANTHROPIC_VERSION_RE.exec(base);
  if (!match) return ANTHROPIC_NEXTGEN_FAMILY_RE.test(base);
  const family = (match[1] ?? "").toLowerCase();
  const major = Number.parseInt(match[2] ?? "0", 10);
  const minor = match[3] !== undefined ? Number.parseInt(match[3], 10) : 0;
  return (
    major >= 5 ||
    family === "fable" ||
    family === "mythos" ||
    (family === "opus" && major === 4 && minor >= 7)
  );
}

export function shouldKeepDiscoveredModel(providerId: LiteByokProviderId, id: string): boolean {
  const lower = id.toLowerCase();
  if (!lower || lower.length > 140) return false;
  if (providerId === "openai") {
    if (
      lower.includes("embedding") ||
      lower.includes("whisper") ||
      lower.includes("tts") ||
      lower.includes("dall-e") ||
      lower.includes("moderation") ||
      lower.includes("babbage") ||
      lower.includes("davinci") ||
      lower.includes("audio") ||
      lower.includes("realtime") ||
      lower.includes("transcribe") ||
      lower.includes("image") ||
      lower.includes("sora")
    ) {
      return false;
    }
    return lower.startsWith("gpt-") || lower.startsWith("o1") || lower.startsWith("o3") || lower.startsWith("o4") || lower.startsWith("chatgpt-");
  }
  if (providerId === "anthropic") {
    return lower.startsWith("claude-");
  }
  if (providerId === "gemini") {
    const base = lower.startsWith("models/") ? lower.slice(7) : lower;
    if (!base.startsWith("gemini-")) return false;
    if (
      base.includes("embedding") ||
      base.includes("imagen") ||
      base.includes("veo") ||
      base.includes("tts") ||
      base.includes("aqa") ||
      base.includes("audio") ||
      base.includes("robotics")
    ) {
      return false;
    }
    return true;
  }
  return true;
}

export function mergeCuratedAndLiveModels(
  preset: LiteByokProviderPreset,
  liveModels: LiteByokModelOption[],
): LiteByokModelOption[] {
  const seen = new Set<string>();
  const merged: LiteByokModelOption[] = [];
  const liveById = new Map(liveModels.map((m) => [m.id, m]));

  for (const curated of preset.models) {
    if (seen.has(curated.id)) continue;
    seen.add(curated.id);
    const live = liveById.get(curated.id);
    merged.push({
      id: curated.id,
      label: curated.label || live?.label || curated.id,
      ...(curated.badge ? { badge: curated.badge } : {}),
    });
  }

  for (const live of liveModels) {
    if (seen.has(live.id)) continue;
    seen.add(live.id);
    merged.push(live);
    if (merged.length >= MAX_RETURNED_MODELS) break;
  }

  return merged;
}

export function parseModelsListPayload(
  providerId: LiteByokProviderId,
  payload: unknown,
): { valid: boolean; models: LiteByokModelOption[] } {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { valid: false, models: [] };
  }
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return { valid: false, models: [] };
  const out: LiteByokModelOption[] = [];
  const seen = new Set<string>();
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { id?: unknown; display_name?: unknown; name?: unknown };
    const rawId = typeof rec.id === "string" ? rec.id.trim() : "";
    const id =
      providerId === "gemini" && rawId.toLowerCase().startsWith("models/")
        ? rawId.slice(7)
        : rawId;
    if (!id || seen.has(id) || !shouldKeepDiscoveredModel(providerId, id)) continue;
    seen.add(id);
    const label =
      typeof rec.display_name === "string" && rec.display_name.trim()
        ? rec.display_name.trim()
        : typeof rec.name === "string" && rec.name.trim()
          ? rec.name.trim()
          : id;
    out.push({ id, label });
    if (out.length >= MAX_RETURNED_MODELS) break;
  }
  return { valid: true, models: out };
}
