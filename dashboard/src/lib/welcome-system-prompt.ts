import { getGoal } from "@/lib/hivra/agent-identity";
import { getPersonaSoulPrompt } from "@/lib/persona-souls-accessor";
import {
  normalizeWelcomePersonalizationDraft,
  type WelcomePersonalizationDraft,
} from "./welcome-personalization";

export function buildHermesWelcomeSystemPrompt(input: {
  agentName?: string | null;
  draft?: WelcomePersonalizationDraft | null;
  basePrompt?: string | null;
}): string {
  const normalized = normalizeWelcomePersonalizationDraft(input.draft);
  const goal = getGoal(normalized.goal);
  const name = (input.agentName || goal.suggestedName).trim() || goal.suggestedName;
  // Persona-souls upgrade: when the chosen persona has an authored soul, that FULL
  // prompt becomes the base — the persona owns its complete identity. When there
  // is no soul (custom persona / no persona), fall back to the agent-type's
  // basePrompt exactly as before. The firstRun launch block is still appended in
  // both cases so the agent always knows the captured goal/context/first task.
  const soulPrompt = getPersonaSoulPrompt(input.draft?.soulPromptId).trim();
  const base = (soulPrompt || input.basePrompt || "").trim();

  // Persona identity + audience (additive; absent → prompt is unchanged).
  const personality = (input.draft?.personality || goal.personality).trim();
  const who = (input.draft?.who || "").trim();
  const business = (input.draft?.business || "").trim();
  const goalsList = Array.isArray(input.draft?.goals)
    ? input.draft!.goals!.map((g) => (g || "").trim()).filter(Boolean)
    : [];

  const firstRun = [
    `You are ${name}.`,
    personality ? `Your personality: ${personality}.` : null,
    `Primary launch focus: ${goal.label} - ${goal.description}`,
    who ? `The user describes themselves as: ${who}.` : null,
    business ? `Their business / product: ${business}.` : null,
    goalsList.length ? `What they want help with: ${goalsList.join(", ")}.` : null,
    normalized.context ? `Launch context from the user: ${normalized.context}` : "No extra launch context was provided yet.",
    normalized.firstTask
      ? `The first task the user wants demonstrated: ${normalized.firstTask}`
      : "No first task was provided yet.",
    "",
    "When the user first messages you in web chat or Telegram:",
    "1. Briefly acknowledge the launch focus and any context above.",
    "2. If the first task is present, start helping with that task immediately.",
    "3. If the first task is missing, ask one orienting question and offer two concrete starter tasks from the launch focus.",
    "4. Keep learning durable preferences and update USER.md or memory when the runtime supports it.",
    "5. Do not ask the user to redo answers already captured during launch.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  return [base, firstRun].filter(Boolean).join("\n\n---\n\n");
}
