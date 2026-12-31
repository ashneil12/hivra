import { createHash } from "node:crypto";
import { AgentTelemetryParser } from "../telemetry-markers";

describe("AgentTelemetryParser", () => {
  it("parses structured markers and verifies chunked sha256 screenshots", () => {
    const parser = new AgentTelemetryParser();
    const imgB64 = Buffer.from("fake-png-bytes-123456").toString("base64");
    const sha = createHash("sha256").update(imgB64, "utf8").digest("hex");

    expect(parser.feedLine("regular build output")).toBe(false);
    expect(parser.feedLine("::hivra-step:: Running Jest suite")).toBe(true);
    expect(parser.feedLine("::hivra-cost:: 0.42")).toBe(true);
    expect(parser.feedLine("::hivra-pr:: https://github.com/hivra-cloud/hivra/pull/99")).toBe(true);
    expect(parser.feedLine("::hivra-summary:: All tests passed.")).toBe(true);
    expect(parser.feedLine(`::hivra-shot:: ${JSON.stringify({ name: "home.png", sha256: sha, parts: 2 })}`)).toBe(true);
    expect(parser.feedLine(`::hivra-shot-part:: ${imgB64.slice(0, 10)}`)).toBe(true);
    expect(parser.feedLine(`::hivra-shot-part:: ${imgB64.slice(10)}`)).toBe(true);

    const snap = parser.snapshot();
    expect(snap.summary).toBe("All tests passed.");
    expect(snap.steps).toEqual(["Running Jest suite"]);
    expect(snap.costUsd).toBe(0.42);
    expect(snap.prUrl).toBe("https://github.com/hivra-cloud/hivra/pull/99");
    expect(snap.shots).toHaveLength(1);
    expect(snap.shots[0]).toMatchObject({ name: "home.png", verified: true, base64: imgB64 });

    // Malformed ::hivra-shot:: clears any previous incomplete shot
    parser.feedLine(`::hivra-shot:: ${JSON.stringify({ name: "a.png", sha256: sha, parts: 2 })}`);
    parser.feedLine("::hivra-shot:: {not-valid-json");
    parser.feedLine("::hivra-shot-part:: AAAA");
    expect(parser.snapshot().shots).toHaveLength(1);
  });
});
