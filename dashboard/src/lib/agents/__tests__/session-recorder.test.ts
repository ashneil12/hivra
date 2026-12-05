import { SecretRedactor } from "@/lib/support-bundle/redactor";
import { AsciinemaCastRecorder, extractCastTail } from "../session-recorder";

describe("AsciinemaCastRecorder", () => {
  it("writes spec-compliant Asciinema v2 JSONL, scrubs secrets, and extracts tail windows", () => {
    const secret = ["hvu", "session", "secret0123456789"].join("_");
    const rec = new AsciinemaCastRecorder({
      title: "Agent Run",
      startedAtMs: 1_700_000_000_000,
      redactor: new SecretRedactor([secret]),
    });

    rec.record("o", `starting with token ${secret}\n`, 1_700_000_001_000);
    rec.record("o", "mid step\n", 1_700_000_050_000);
    rec.record("o", "final step\n", 1_700_000_100_000);

    const full = rec.toCastString();
    expect(full).not.toContain(secret);
    const lines = full.trim().split("\n");
    expect(JSON.parse(lines[0])).toMatchObject({ version: 2, title: "Agent Run" });
    expect(JSON.parse(lines[1])[0]).toBe(1);

    const tail = extractCastTail(full, 60).trim().split("\n");
    expect(tail).toHaveLength(3); // header + t=50 + t=100
    expect(JSON.parse(tail[1])[0]).toBe(50);
  });

  it("evicts 5,000 frames in O(1) amortized time (< 150ms) without O(n^2) shift stalls", () => {
    const rec = new AsciinemaCastRecorder({
      startedAtMs: 1_700_000_000_000,
      maxBytes: 4096,
      redactor: new SecretRedactor([]),
    });
    const t0 = performance.now();
    for (let i = 0; i < 5000; i += 1) {
      rec.record("o", `line ${i} output payload\n`, 1_700_000_000_000 + i * 10);
    }
    const elapsedMs = performance.now() - t0;
    expect(elapsedMs).toBeLessThan(150);
    const out = rec.toCastString();
    expect(Buffer.byteLength(out, "utf8")).toBeLessThan(5000);
    expect(out).toContain("line 4999");
    expect(out).not.toContain("line 0 ");
  });
});
