import { computeHostFactsHash, renderHostReadmeMarkdown } from "../host-readme";

describe("host-readme", () => {
  it("produces order-independent fact hashes and readable agent Markdown", () => {
    const f1 = {
      name: "mac-studio",
      platform: "darwin",
      arch: "arm64",
      cpus: 12,
      memoryGb: 64,
      gpuName: "Apple M2 Max",
      gpuVramGb: 64,
      localModels: ["qwen2.5-coder:32b", "llama3.3:70b"],
      workspaceRoots: ["/srv/app", "/srv/docs"],
      postureGrade: "A" as const,
    };
    const f2 = {
      ...f1,
      localModels: ["llama3.3:70b", "qwen2.5-coder:32b"],
      workspaceRoots: ["/srv/docs", "/srv/app"],
    };

    expect(computeHostFactsHash(f1)).toBe(computeHostFactsHash(f2));
    const md = renderHostReadmeMarkdown(f1);
    expect(md).toContain("# Host: mac-studio");
    expect(md).toContain("qwen2.5-coder:32b");
    expect(md).toContain("Grade A");
  });
});
