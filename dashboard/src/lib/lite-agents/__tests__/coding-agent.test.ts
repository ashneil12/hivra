import {
  buildCodingAgentInvocation,
  detectMissingCodingCliHint,
} from "../coding-agent";

describe("lite-agents coding-agent CLI invocation builder", () => {
  it("passes prompt and workdir strictly as positional argv items with zero shell interpolation", () => {
    const maliciousPrompt = 'Fix tests $(rm -rf /) `whoami` && echo "pwned"';
    const inv = buildCodingAgentInvocation({
      cli: "claude",
      mode: "edit",
      workdir: "/workspace/my app",
      prompt: maliciousPrompt,
    });

    expect(inv.ok).toBe(true);
    if (!inv.ok) return;
    expect(inv.argv[0]).toBe("/bin/sh");
    expect(inv.argv[1]).toBe("-c");
    expect(inv.argv[2]).not.toContain(maliciousPrompt);
    expect(inv.argv[2]).not.toContain("/workspace/my app");
    expect(inv.argv[2]).toContain('-- "$PROMPT"');
    expect(inv.argv[3]).toBe("_");
    expect(inv.argv[4]).toBe("claude");
    expect(inv.argv[5]).toBe("edit");
    expect(inv.argv[6]).toBe("/workspace/my app");
    expect(inv.argv[7]).toBe(maliciousPrompt);
  });

  it("defaults to read_only mode and validates cli, prompt, and workdir safely", () => {
    const ok = buildCodingAgentInvocation({
      cli: "codex",
      prompt: "Audit src/auth.ts for edge cases",
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.mode).toBe("read_only");
      expect(ok.argv[5]).toBe("read_only");
    }

    expect(buildCodingAgentInvocation({ cli: "bash", prompt: "hi" })).toEqual({
      ok: false,
      error: "invalid_coding_cli",
    });
    expect(buildCodingAgentInvocation({ cli: "auto", prompt: "   " })).toEqual({
      ok: false,
      error: "invalid_coding_prompt",
    });
    expect(
      buildCodingAgentInvocation({
        cli: "claude",
        prompt: "hi",
        workdir: "/tmp/foo\nrm -rf /",
      }),
    ).toEqual({
      ok: false,
      error: "invalid_workdir",
    });
  });

  it("detects missing CLI markers and emits actionable install guidance", () => {
    expect(detectMissingCodingCliHint("HIVRA_CODING_CLI_MISSING:claude\n", 127)).toContain(
      "@anthropic-ai/claude-code",
    );
    expect(detectMissingCodingCliHint("HIVRA_CODING_CLI_MISSING:codex\n", 127)).toContain(
      "@openai/codex",
    );
    expect(detectMissingCodingCliHint("HIVRA_CODING_CLI_MISSING:auto\n", 127)).toContain(
      "Neither Claude Code",
    );
    expect(detectMissingCodingCliHint("all good", 0)).toBeNull();
  });

  it("rejects multi-byte UTF-8 prompts exceeding 4000 bytes so gVisor argv cap never trips", () => {
    const overBytes = "é".repeat(2500);
    expect(buildCodingAgentInvocation({ cli: "claude", prompt: overBytes })).toEqual({
      ok: false,
      error: "invalid_coding_prompt",
    });
  });
});
