import { MAX_CONTEXT_LEN } from "@/lib/hivra/agent-limits";
import { createLaunchDraft, parseStoredLaunchDraft } from "../draft-store";
import {
  buildLiteHandoffContext,
  buildLiteHandoffPayload,
  loadLiteLaunchHandoff,
  profileCarriesLiteContext,
  safeLiteAgentRef,
} from "../lite-handoff";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

describe("lite-handoff", () => {
  it("validates UUIDv4 personal agent ids strictly", () => {
    expect(safeLiteAgentRef(AGENT_ID)).toBe(AGENT_ID);
    expect(safeLiteAgentRef("  11111111-1111-4111-8111-111111111111  ")).toBe(AGENT_ID);
    expect(safeLiteAgentRef("../etc/passwd")).toBeNull();
    expect(safeLiteAgentRef("not-a-uuid")).toBeNull();
  });

  it("builds bounded context from persona and up to 20 saved notes", () => {
    const context = buildLiteHandoffContext({
      name: "Pip",
      persona: "Direct, calm executive assistant.",
      notes: [{ text: "Lives in London" }, { text: "Prefers bullet points" }],
      sharedMemoryConnected: true,
    });
    expect(context).toContain("Direct, calm executive assistant.");
    expect(context).toContain("- Lives in London");
    expect(context).toContain("- Prefers bullet points");
    expect(context.length).toBeLessThanOrEqual(MAX_CONTEXT_LEN);

    const huge = buildLiteHandoffContext({
      name: "Pip",
      persona: "a".repeat(3000),
      notes: [],
      sharedMemoryConnected: false,
    });
    expect(huge.length).toBeLessThanOrEqual(MAX_CONTEXT_LEN);
  });

  it("loads personal agent details through the authenticated lite-agents route", async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        agent: {
          id: AGENT_ID,
          name: "Pip",
          persona: "Warm and concise.",
          notes: [{ id: 1, text: "Ships every Friday" }],
          sharedMemoryConnected: true,
        },
      }),
    }) as unknown as typeof fetch;

    const res = await loadLiteLaunchHandoff(AGENT_ID, fetcher);
    expect(fetcher).toHaveBeenCalledWith(
      `/api/lite-agents/agents/${AGENT_ID}`,
      expect.objectContaining({ cache: "no-store", credentials: "same-origin" }),
    );
    expect(res.status).toBe("found");
    if (res.status !== "found") return;
    expect(res.handoff).toMatchObject({
      liteAgentId: AGENT_ID,
      name: "Pip",
      noteCount: 1,
      sharedMemoryConnected: true,
    });
    expect(res.handoff.context).toContain("Warm and concise.");
    expect(res.handoff.context).toContain("Ships every Friday");
  });

  it("reserves budget for saved notes when persona is long and reports exact carried noteCount", () => {
    const res = buildLiteHandoffPayload({
      name: "Pip",
      persona: "p".repeat(2500),
      notes: [
        { text: "Lives in London" },
        { text: "Ships every Friday" },
      ],
    });
    expect(res.context.length).toBeLessThanOrEqual(MAX_CONTEXT_LEN);
    expect(res.context).toContain("- Lives in London");
    expect(res.context).toContain("- Ships every Friday");
    expect(res.noteCount).toBe(2);

    const manyLongNotes = buildLiteHandoffPayload({
      name: "Pip",
      persona: "Short persona.",
      notes: Array.from({ length: 15 }, (_, i) => ({ text: `Note ${i + 1}: ` + "x".repeat(220) })),
    });
    expect(manyLongNotes.context.length).toBeLessThanOrEqual(MAX_CONTEXT_LEN);
    const bulletLines = manyLongNotes.context.split("\n").filter((l) => l.startsWith("- "));
    expect(manyLongNotes.noteCount).toBe(bulletLines.length);
    expect(manyLongNotes.noteCount).toBeGreaterThan(0);
    expect(manyLongNotes.noteCount).toBeLessThan(15);

    // No persona and no notes does not synthesize a Shared Memory claim into context
    const empty = buildLiteHandoffContext({
      name: "Pip",
      persona: "",
      notes: [],
      sharedMemoryConnected: true,
    });
    expect(empty).toBe("");
  });

  it("identifies runtimes that apply Hivra onboarding context vs dashboard-surface runtimes", () => {
    expect(profileCarriesLiteContext("codex")).toBe(true);
    expect(profileCarriesLiteContext("claude-code")).toBe(true);
    expect(profileCarriesLiteContext("hermes")).toBe(true);
    expect(profileCarriesLiteContext("hermes-computer")).toBe(false);
    expect(profileCarriesLiteContext("deepseek-harness")).toBe(false);
    expect(profileCarriesLiteContext("openclaw")).toBe(false);
    expect(profileCarriesLiteContext(null)).toBe(false);
  });

  it("persists liteHandoff safely in launch drafts across reloads and upgrade detours", () => {
    const draft = {
      ...createLaunchDraft(),
      liteHandoff: {
        liteAgentId: AGENT_ID,
        name: "Pip",
        context: "Warm and concise.",
        noteCount: 2,
        sharedMemoryConnected: true,
      },
    };
    const restored = parseStoredLaunchDraft(JSON.stringify(draft));
    expect(restored?.liteHandoff).toEqual(draft.liteHandoff);
  });
});
