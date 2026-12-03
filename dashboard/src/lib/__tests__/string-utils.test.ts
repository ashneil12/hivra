import {
  hasHostname,
  hasHostnameSuffix,
  trimLeadingSlashes,
  trimTrailingSlashes,
} from "@/lib/string-utils";

describe("string-utils linear trim & URL host helpers", () => {
  it("trims trailing and leading slashes in linear time without regex backtracking", () => {
    expect(trimTrailingSlashes("https://hivra.cloud///")).toBe("https://hivra.cloud");
    expect(trimTrailingSlashes("///")).toBe("");
    expect(trimTrailingSlashes("https://hivra.cloud")).toBe("https://hivra.cloud");
    expect(trimLeadingSlashes("///api/v1")).toBe("api/v1");
  });

  it("matches exact hostnames and rejects substring spoofing", () => {
    expect(hasHostname("https://canary.hermesos.cloud/dashboard", "canary.hermesos.cloud")).toBe(true);
    expect(hasHostname("https://evil.example/?next=canary.hermesos.cloud", "canary.hermesos.cloud")).toBe(false);
    expect(hasHostname("https://canary.hermesos.cloud.evil.example/", "canary.hermesos.cloud")).toBe(false);
  });

  it("matches hostname suffixes strictly by DNS label boundary", () => {
    expect(hasHostnameSuffix("https://abc.agents.hermesos.cloud/health", ".agents.hermesos.cloud")).toBe(true);
    expect(hasHostnameSuffix("https://evil.example/.agents.hermesos.cloud", ".agents.hermesos.cloud")).toBe(false);
    expect(hasHostnameSuffix("https://agents.hermesos.cloud", ".agents.hermesos.cloud")).toBe(false);
  });
});
