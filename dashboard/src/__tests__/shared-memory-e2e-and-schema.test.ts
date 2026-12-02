/** @jest-environment node */
import { execFileSync } from "node:child_process";
import path from "node:path";

describe("shared memory schema, agent-link, and end-to-end suites", () => {
  it("applies the Tier A and workflows/apps migrations twice and holds all schema and privilege guarantees", () => {
    const output = execFileSync(
      process.execPath,
      [path.resolve(__dirname, "../../scripts/test-shared-memory-schema.cjs")],
      { encoding: "utf8", timeout: 90_000 },
    );
    expect(output).toContain("PASS shared memory Tier A schema");
  }, 100_000);

  it("passes all 15 real end-to-end shared memory scenarios over PGlite, HTTP gateway, and stdio MCP", () => {
    const output = execFileSync(
      process.execPath,
      [path.resolve(__dirname, "../../scripts/test-shared-memory-e2e.cjs")],
      { encoding: "utf8", timeout: 120_000 },
    );
    expect(output).toContain("PASS shared memory system end-to-end (all 15 scenarios)");
  }, 130_000);

  it("passes the zero-dependency hivra-agent-link and hivra-mem CLI test suite", () => {
    const output = execFileSync(
      process.execPath,
      [
        "--test",
        path.resolve(__dirname, "../../../services/hivra-agent-link/test/link.test.mjs"),
        path.resolve(__dirname, "../../../services/hivra-agent-link/test/capture-hook.test.mjs"),
        path.resolve(__dirname, "../../../services/hivra-agent-link/test/local-cli-summarizer.test.mjs"),
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(output).toContain("fail 0");
  }, 70_000);

  it("passes the scale-to-zero gbrain-runner supervisor test suite", () => {
    const output = execFileSync(
      process.execPath,
      ["--test", path.resolve(__dirname, "../../../services/gbrain-runner/test/runner.test.mjs")],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(output).toContain("fail 0");
  }, 70_000);
});
