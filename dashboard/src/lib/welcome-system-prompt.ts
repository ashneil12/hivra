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
    "When the user first messages you in web chat or Telegram, use the launch focus and context above directly rather than re-asking questions they already answered during launch. If a first task is present, begin helping with it immediately; otherwise ask one focused orienting question and suggest two concrete starter tasks from their launch focus. Record durable user preferences in USER.md or memory as you learn them when the runtime supports it.",
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  return [base, firstRun].filter(Boolean).join("\n\n---\n\n");
}
