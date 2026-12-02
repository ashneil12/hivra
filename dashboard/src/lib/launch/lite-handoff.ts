import { MAX_CONTEXT_LEN } from "@/lib/hivra/agent-limits";
import {
  LAUNCH_NAME_MAX_LENGTH,
  type LaunchDraftLiteHandoff,
  type LaunchProfileId,
} from "./contracts";

const LITE_AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_CARRIED_NOTES = 20;
const MIN_NOTES_BUDGET = 1000;

export function safeLiteAgentRef(value: unknown): string | null {
  return typeof value === "string" && LITE_AGENT_ID.test(value.trim())
    ? value.trim().toLowerCase()
    : null;
}

/**
 * Only Claude Code, Codex (via ~/USER.md & ~/SOUL.md), and legacy Hermes
 * (via systemPrompt) apply Hivra's onboarding context on launch. Dashboard-surface
 * runtimes use their own instruction files and carry over name (+ Shared Memory).
 */
export function profileCarriesLiteContext(profileId: LaunchProfileId | null): boolean {
  return profileId === "codex" || profileId === "claude-code" || profileId === "hermes";
}

export function buildLiteHandoffPayload(input: {
  name: string;
  persona: string;
  notes: Array<{ text: string }>;
}): { context: string; noteCount: number } {
  const persona = input.persona.trim();
  const rawNotes = input.notes
    .map((n) => n.text.trim())
    .filter(Boolean)
    .slice(0, MAX_CARRIED_NOTES);

  if (rawNotes.length === 0) {
    const context = persona.length <= MAX_CONTEXT_LEN
      ? persona
      : persona.slice(0, MAX_CONTEXT_LEN).trimEnd();
    return { context, noteCount: 0 };
  }

  const header = `Memory notes carried from personal cloud agent ${input.name}:`;
  const noteLines = rawNotes.map((text) => `- ${text}`);
  const fullNotesBlock = [header, ...noteLines].join("\n");
  const fullCombined = persona ? `${persona}\n\n${fullNotesBlock}` : fullNotesBlock;
  if (fullCombined.length <= MAX_CONTEXT_LEN) {
    return { context: fullCombined, noteCount: rawNotes.length };
  }

  let keptPersona = "";
  let notesBudget = MAX_CONTEXT_LEN;
  if (persona) {
    const maxPersonaBudget = Math.max(
      MAX_CONTEXT_LEN - MIN_NOTES_BUDGET - 2,
      MAX_CONTEXT_LEN - fullNotesBlock.length - 2,
    );
    const personaCap = Math.min(persona.length, Math.max(0, maxPersonaBudget));
    keptPersona = persona.slice(0, personaCap).trimEnd();
    notesBudget = keptPersona ? MAX_CONTEXT_LEN - keptPersona.length - 2 : MAX_CONTEXT_LEN;
  }

  const includedLines: string[] = [];
  let used = header.length;
  for (const line of noteLines) {
    const addition = 1 + line.length;
    if (used + addition <= notesBudget) {
      includedLines.push(line);
      used += addition;
    } else if (includedLines.length === 0 && notesBudget > header.length + 4) {
      const available = notesBudget - header.length - 1;
      const truncated = line.slice(0, available).trimEnd();
      if (truncated.length > 2) {
        includedLines.push(truncated);
      }
      break;
    } else {
      break;
    }
  }

  if (includedLines.length === 0) {
    const fallbackPersona = persona.slice(0, MAX_CONTEXT_LEN).trimEnd();
    return { context: fallbackPersona, noteCount: 0 };
  }

  const notesBlock = [header, ...includedLines].join("\n");
  const context = keptPersona ? `${keptPersona}\n\n${notesBlock}` : notesBlock;
  return { context, noteCount: includedLines.length };
}

export function buildLiteHandoffContext(input: {
  name: string;
  persona: string;
  notes: Array<{ text: string }>;
  sharedMemoryConnected?: boolean;
}): string {
  return buildLiteHandoffPayload(input).context;
}

export type LiteHandoffLookup =
  | { status: "found"; handoff: LaunchDraftLiteHandoff }
  | { status: "unavailable"; message: string }
  | { status: "failed"; message: string };

const UNAVAILABLE = "That personal agent is no longer available. Choose what to launch instead.";

export async function loadLiteLaunchHandoff(
  agentId: string,
  fetcher: typeof fetch = fetch,
): Promise<LiteHandoffLookup> {
  const safeId = safeLiteAgentRef(agentId);
  if (!safeId) return { status: "unavailable", message: UNAVAILABLE };
  try {
    const response = await fetcher(`/api/lite-agents/agents/${encodeURIComponent(safeId)}`, {
      cache: "no-store",
      credentials: "same-origin",
    });
    if (response.status === 404 || response.status === 403) {
      return { status: "unavailable", message: UNAVAILABLE };
    }
    const body = (await response.json().catch(() => null)) as {
      agent?: {
        id?: unknown;
        name?: unknown;
        persona?: unknown;
        notes?: unknown;
        sharedMemoryConnected?: unknown;
      };
    } | null;
    if (!response.ok || !body?.agent) {
      return {
        status: "failed",
        message: "Couldn't load your personal agent details. Try again, or choose what to launch instead.",
      };
    }
    const raw = body.agent;
    const id = safeLiteAgentRef(raw.id) ?? safeId;
    const name =
      typeof raw.name === "string" && raw.name.trim()
        ? raw.name.trim().slice(0, LAUNCH_NAME_MAX_LENGTH)
        : "Personal Agent";
    const persona = typeof raw.persona === "string" ? raw.persona : "";
    const notes = Array.isArray(raw.notes)
      ? raw.notes
          .filter(
            (n): n is { text: string } =>
              Boolean(n && typeof n === "object" && typeof (n as { text?: unknown }).text === "string"),
          )
          .map((n) => ({ text: n.text }))
      : [];
    const sharedMemoryConnected = raw.sharedMemoryConnected === true;
    const { context, noteCount } = buildLiteHandoffPayload({ name, persona, notes });
    return {
      status: "found",
      handoff: {
        liteAgentId: id,
        name,
        context,
        noteCount,
        sharedMemoryConnected,
      },
    };
  } catch {
    return {
      status: "failed",
      message: "Couldn't load your personal agent details. Try again, or choose what to launch instead.",
    };
  }
}
