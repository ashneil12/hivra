import {
  IMPORT_PROVIDERS,
  parseExternalMemoryImport,
} from "@/lib/agent-network/brain-importer";

describe("brain-importer", () => {
  it("exports the four supported providers", () => {
    expect(IMPORT_PROVIDERS).toEqual(["chatgpt", "claude", "gemini", "markdown"]);
  });

  it("returns empty results for blank input", () => {
    const result = parseExternalMemoryImport({
      provider: "chatgpt",
      rawText: "   \n\n  ",
    });
    expect(result).toEqual({
      provider: "chatgpt",
      pages: [],
      skippedSensitive: [],
    });
  });

  it("parses ChatGPT plain-text memory bullets into categorized pages", () => {
    const rawText = [
      "- User prefers concise TypeScript examples with strict types",
      "- Working on the Hivra project architecture and roadmap",
      "- Lives in Melbourne and drinks flat whites",
    ].join("\n");

    const result = parseExternalMemoryImport({
      provider: "chatgpt",
      rawText,
    });

    expect(result.skippedSensitive).toHaveLength(0);
    expect(result.pages).toHaveLength(3);

    const pref = result.pages.find((p) => p.pageType === "preference");
    const proj = result.pages.find((p) => p.pageType === "project");
    const note = result.pages.find((p) => p.pageType === "note");

    expect(pref).toBeDefined();
    expect(pref?.slug).toBe("imported/chatgpt-chatgpt-preferences");
    expect(pref?.tags).toEqual(["imported", "chatgpt"]);
    expect(pref?.bodyMd).toContain("concise TypeScript");

    expect(proj?.slug).toBe("imported/chatgpt-chatgpt-projects");
    expect(proj?.bodyMd).toContain("Hivra project");

    expect(note?.slug).toBe("imported/chatgpt-chatgpt-notes");
    expect(note?.bodyMd).toContain("Melbourne");
  });

  it("parses ChatGPT conversations.json array and { memories } JSON", () => {
    const conversationsJson = JSON.stringify([
      {
        title: "Hivra Deployment Roadmap",
        mapping: {
          n1: {
            message: {
              author: { role: "user" },
              content: { parts: ["Plan our canary project deployment"] },
            },
          },
          n2: {
            message: {
              author: { role: "assistant" },
              content: { parts: ["Let's ship behind a feature flag first."] },
            },
          },
        },
      },
    ]);

    const convResult = parseExternalMemoryImport({
      provider: "chatgpt",
      rawText: conversationsJson,
    });
    expect(convResult.pages).toHaveLength(1);
    expect(convResult.pages[0].slug).toBe("imported/chatgpt-hivra-deployment-roadmap");
    expect(convResult.pages[0].pageType).toBe("project");
    expect(convResult.pages[0].bodyMd).toContain("**User:** Plan our canary project deployment");
    expect(convResult.pages[0].bodyMd).toContain("**Assistant:** Let's ship behind a feature flag first.");

    const memoriesJson = JSON.stringify({
      memories: [
        { title: "Writing Style", content: "Always use direct, concise formatting." },
        { title: "Team Notes", content: "Weekly sync happens on Tuesdays." },
      ],
    });
    const memResult = parseExternalMemoryImport({
      provider: "chatgpt",
      rawText: memoriesJson,
    });
    expect(memResult.pages).toHaveLength(2);
    expect(memResult.pages[0].pageType).toBe("preference");
    expect(memResult.pages[1].pageType).toBe("note");
  });

  it("parses Claude CLAUDE.md headings and JSON { memories }", () => {
    const claudeMd = [
      "# Communication Style",
      "Prefer short bullet points and avoid filler.",
      "",
      "## Active Project",
      "Building the shared memory repository and MCP gateway.",
    ].join("\n");

    const mdRes = parseExternalMemoryImport({
      provider: "claude",
      rawText: claudeMd,
    });
    expect(mdRes.pages).toHaveLength(2);
    expect(mdRes.pages[0].slug).toBe("imported/claude-communication-style");
    expect(mdRes.pages[0].pageType).toBe("preference");
    expect(mdRes.pages[0].tags).toEqual(["imported", "claude"]);
    expect(mdRes.pages[1].slug).toBe("imported/claude-active-project");
    expect(mdRes.pages[1].pageType).toBe("project");

    const jsonRes = parseExternalMemoryImport({
      provider: "claude",
      rawText: JSON.stringify({
        memories: ["Always prefer functional TypeScript patterns"],
      }),
    });
    expect(jsonRes.pages).toHaveLength(1);
    expect(jsonRes.pages[0].pageType).toBe("preference");
  });

  it("parses Gemini Saved Info bullets and JSON", () => {
    const bullets = [
      "• I prefer metric units and 24-hour time format.",
      "• My main project is an open-source agent platform.",
    ].join("\n");

    const res = parseExternalMemoryImport({
      provider: "gemini",
      rawText: bullets,
    });
    expect(res.pages).toHaveLength(2);
    expect(res.pages.every((p) => p.tags.includes("gemini"))).toBe(true);
    expect(res.pages.map((p) => p.pageType).sort()).toEqual(["preference", "project"]);

    const jsonRes = parseExternalMemoryImport({
      provider: "gemini",
      rawText: JSON.stringify({ savedInfo: ["I am vegetarian"] }),
    });
    expect(jsonRes.pages).toHaveLength(1);
    expect(jsonRes.pages[0].pageType).toBe("note");
  });

  it("splits markdown by # and ## headings and deduplicates colliding slugs", () => {
    const md = [
      "# Notes",
      "First note body.",
      "",
      "## Notes",
      "Second note body.",
    ].join("\n");

    const res = parseExternalMemoryImport({
      provider: "markdown",
      rawText: md,
    });
    expect(res.pages).toHaveLength(2);
    expect(res.pages[0].slug).toBe("imported/markdown-notes");
    expect(res.pages[1].slug).toBe("imported/markdown-notes-2");
  });

  it("omits sensitive secret-bearing pages and records them in skippedSensitive", () => {
    const md = [
      "# Safe Preferences",
      "Always use strict TypeScript and concise answers.",
      "",
      "# Credentials",
      "My OpenAI key is sk-proj-1234567890abcdefghijklmnop",
      "",
      "# GitHub Token",
      "ghp_1234567890abcdefghijklmnopqrstuv",
    ].join("\n");

    const res = parseExternalMemoryImport({
      provider: "claude",
      rawText: md,
    });

    expect(res.pages).toHaveLength(1);
    expect(res.pages[0].title).toBe("Safe Preferences");
    expect(res.skippedSensitive).toHaveLength(2);
    expect(res.skippedSensitive.map((s) => s.title)).toEqual([
      "Credentials",
      "GitHub Token",
    ]);
    expect(res.skippedSensitive[0].reason).toMatch(/sensitive content/i);
  });

  it("omits sensitive bullet items while keeping safe bullets in plain-text imports", () => {
    const fakeSecret = ["sk", "live", "1234567890abcdefghijklmnop"].join("_");
    const rawText = [
      "- I prefer dark mode in all editors",
      `- Secret key: ${fakeSecret}`,
    ].join("\n");

    const res = parseExternalMemoryImport({
      provider: "chatgpt",
      rawText,
    });

    expect(res.pages).toHaveLength(1);
    expect(res.pages[0].bodyMd).toContain("dark mode");
    expect(res.pages[0].bodyMd).not.toContain(fakeSecret);
    expect(res.skippedSensitive).toHaveLength(1);
  });
});
