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

  it("sets generous default turn budgets and clamps optional maxTurns passed as positional argv $5", () => {
    const editInv = buildCodingAgentInvocation({ cli: "claude", mode: "edit", prompt: "Fix bug" });
    expect(editInv.ok).toBe(true);
    if (editInv.ok) {
      expect(editInv.maxTurns).toBe(32);
      expect(editInv.argv[8]).toBe("32");
      expect(editInv.argv[2]).toContain('--max-turns "$TURNS"');
    }

    const roInv = buildCodingAgentInvocation({ cli: "claude", mode: "read_only", prompt: "Audit" });
    expect(roInv.ok).toBe(true);
    if (roInv.ok) {
      expect(roInv.maxTurns).toBe(20);
      expect(roInv.argv[8]).toBe("20");
    }

    const customInv = buildCodingAgentInvocation({
      cli: "claude",
      mode: "edit",
      prompt: "Refactor",
      maxTurns: 250,
    });
    expect(customInv.ok).toBe(true);
    if (customInv.ok) {
      expect(customInv.maxTurns).toBe(100);
      expect(customInv.argv[8]).toBe("100");
    }

    // Blank strings and booleans fall back to defaults instead of coercing to 1
    for (const bad of ["   ", false, true, []]) {
      const inv = buildCodingAgentInvocation({ cli: "claude", mode: "edit", prompt: "Fix", maxTurns: bad });
      expect(inv.ok).toBe(true);
      if (inv.ok) expect(inv.maxTurns).toBe(32);
    }
  });

  it("supports Antigravity ('agy') and Gemini ('gemini') CLIs with edit and read-only modes", () => {
    const agyInv = buildCodingAgentInvocation({ cli: "agy", mode: "edit", prompt: "Fix build" });
    expect(agyInv.ok).toBe(true);
    if (agyInv.ok) {
      expect(agyInv.argv[4]).toBe("agy");
      expect(agyInv.argv[2]).toContain('--mode accept-edits --print="$PROMPT"');
      expect(agyInv.argv[2]).toContain('--mode plan --print="$PROMPT"');
    }

    const gemInv = buildCodingAgentInvocation({ cli: "gemini", mode: "read_only", prompt: "--yolo Audit code" });
    expect(gemInv.ok).toBe(true);
    if (gemInv.ok) {
      expect(gemInv.argv[4]).toBe("gemini");
      expect(gemInv.argv[2]).toContain('--approval-mode auto_edit --output-format text --prompt="$PROMPT"');
      expect(gemInv.argv[2]).toContain('--approval-mode plan --output-format text --prompt="$PROMPT"');
      expect(gemInv.argv[7]).toBe("--yolo Audit code");
    }

    expect(detectMissingCodingCliHint("HIVRA_CODING_CLI_MISSING:agy\n", 127)).toContain("Antigravity CLI");
    expect(detectMissingCodingCliHint("HIVRA_CODING_CLI_MISSING:gemini\n", 127)).toContain("@google/gemini-cli");
  });
});
