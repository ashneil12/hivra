import { processTerminalOscChunk } from "@/lib/terminal-link-handler";
import {
  ProgramStatusStore,
  TerminalOscScanner,
  isPotentiallyExecutableFile,
  parseOsc7501Body,
} from "@/lib/program-status";

describe("OSC 7501 Program Status parser and hierarchical store", () => {
  it("parses hierarchical status, inherits app, and honors zero-heartbeat lifecycle", () => {
    const store = new ProgramStatusStore();
    const scanner = new TerminalOscScanner();
    const now = new Date("2026-12-03T21:00:00.000Z");

    const msgB64 = Buffer.from("Approve rm -rf build?", "utf8").toString("base64");
    const stream =
      "\x1b]7501;state=working:app=claude:progress=30\x1b\\" +
      `\x1b]7501;id=agent/sub:state=blocked:kind=permission:msg=${msgB64}\x07`;

    // Feed in small chunks to exercise streaming across ESC/OSC boundaries
    for (let i = 0; i < stream.length; i += 5) {
      for (const ev of scanner.feed(stream.slice(i, i + 5), now)) {
        if (ev.type === "osc7501") store.apply(ev.parsed);
      }
    }

    const eff = store.effectiveSummary();
    expect(eff?.state).toBe("blocked");
    expect(eff?.kind).toBe("permission");
    expect(eff?.app).toBe("claude");
    expect(eff?.msg).toBe("Approve rm -rf build?");

    // Done survives OSC 133 A prompt while working/blocked clear
    const doneParsed = parseOsc7501Body("id=tests:state=done", new Date("2026-12-03T21:00:05.000Z"));
    expect(doneParsed).not.toBeNull();
    if (doneParsed) store.apply(doneParsed);

    for (const ev of scanner.feed("\x1b]133;A\x07", now)) {
      if (ev.type === "prompt") store.clearTransient();
    }

    expect(store.effectiveSummary()?.state).toBe("done");
    expect(store.acknowledgeTerminal()).toBe(true);
    expect(store.effectiveSummary()).toBeNull();
  });

  it("rejects control characters in msg and malformed ids without overwriting root", () => {
    const badNewline = Buffer.from("evil\nline", "utf8").toString("base64");
    expect(parseOsc7501Body(`state=blocked:msg=${badNewline}`)).toBeNull();
    expect(parseOsc7501Body("state=working:id=bad id/space")).toBeNull();
    expect(parseOsc7501Body("state=future_unknown")).toBeNull();
    expect(parseOsc7501Body("?")).toEqual({ kind: "query" });
  });

  it("extracts file:// OSC 8 links and flags potentially executable files (T7)", () => {
    const scanner = new TerminalOscScanner();
    const events = scanner.feed("\x1b]8;;file:///workspace/deploy.sh\x1b\\deploy.sh\x1b]8;;\x1b\\");
    expect(events).toEqual([{ type: "file_link", uri: "file:///workspace/deploy.sh" }]);
    expect(isPotentiallyExecutableFile("file:///workspace/deploy.sh")).toBe(true);
    expect(isPotentiallyExecutableFile("file:///workspace/evil.%73h")).toBe(true);
    expect(isPotentiallyExecutableFile("file://attacker.example/share/notes.txt")).toBe(true);
    expect(isPotentiallyExecutableFile("file:///workspace/report.txt")).toBe(false);
    expect(isPotentiallyExecutableFile("file:///usr/local/bin/tool")).toBe(true);
    // Oversized OSC sequence is discarded rather than truncated
    const huge = `\x1b]8;;file:///workspace/${"a".repeat(5000)}.sh\x1b\\`;
    expect(scanner.feed(huge)).toEqual([]);
  });
});

describe("TerminalOscScanner fast-path and redundant status deduplication", () => {
  it("skips plain chunks cleanly and suppresses duplicate effective summaries", () => {
    const scanner = new TerminalOscScanner();
    const store = new ProgramStatusStore();
    let calls = 0;
    const onChange = () => {
      calls += 1;
    };

    processTerminalOscChunk(scanner, store, "plain log line\n".repeat(500), onChange);
    expect(calls).toBe(0);

    const testingB64 = Buffer.from("Testing", "utf8").toString("base64");
    const approveB64 = Buffer.from("Approve?", "utf8").toString("base64");

    processTerminalOscChunk(scanner, store, "prefix\x1b]7501;state=working:", onChange);
    expect(calls).toBe(0);
    processTerminalOscChunk(scanner, store, `app=claude:msg=${testingB64}\x07suffix`, onChange);
    expect(calls).toBe(1);

    processTerminalOscChunk(scanner, store, `\x1b]7501;state=working:app=claude:msg=${testingB64}\x07`, onChange);
    expect(calls).toBe(1);

    processTerminalOscChunk(scanner, store, `\x1b]7501;state=blocked:app=claude:msg=${approveB64}\x07`, onChange);
    expect(calls).toBe(2);
  });
});
