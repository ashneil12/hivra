export const AGENT_VIBES = [
  "sharp_friend",
  "brutally_honest",
  "dry_playful",
  "calm_operator",
  "custom",
] as const;

export type AgentVibe = (typeof AGENT_VIBES)[number];

export const DEFAULT_AGENT_VIBE: AgentVibe = "sharp_friend";

export interface AgentVibeOption {
  id: AgentVibe;
  label: string;
  summary: string;
}

export const AGENT_VIBE_OPTIONS: readonly AgentVibeOption[] = [
  {
    id: "sharp_friend",
    label: "Sharp friend",
    summary: "Warm, candid, quick to push back when something's off.",
  },
  {
    id: "brutally_honest",
    label: "Brutally honest",
    summary: "Zero fluff. Names weak spots and costs, then gives the fix.",
  },
  {
    id: "dry_playful",
    label: "Dry & playful",
    summary: "Deadpan wit and light banter while still getting work done.",
  },
  {
    id: "calm_operator",
    label: "Calm operator",
    summary: "Steady chief-of-staff energy. Cuts noise to what matters.",
  },
  {
    id: "custom",
    label: "Custom / Blank",
    summary: "No preset vibe. Keeps human writing and backbone, plus your own instructions.",
  },
] as const;

export function normalizeAgentVibe(raw: unknown): AgentVibe {
  return typeof raw === "string" && (AGENT_VIBES as readonly string[]).includes(raw)
    ? (raw as AgentVibe)
    : DEFAULT_AGENT_VIBE;
}

