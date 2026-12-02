import { THIRD_PARTY_WORK_RUNTIMES, getThirdPartyWorkRuntime } from "../work-runtimes";

describe("THIRD_PARTY_WORK_RUNTIMES", () => {
  it("lists Nuphos and Rerun as unbundled third-party runtimes requiring a real computer", () => {
    expect(THIRD_PARTY_WORK_RUNTIMES.map((r) => r.key)).toEqual(["nuphos", "rerun"]);
    for (const runtime of THIRD_PARTY_WORK_RUNTIMES) {
      expect(runtime.distribution).toBe("external_unbundled");
      expect(runtime.requiresRealComputer).toBe(true);
      expect(runtime.minCloudHolderTierForOwnMachine).toBe("builder");
    }
    expect(getThirdPartyWorkRuntime("rerun")?.upstreamLicense).toBe("AGPL-3.0");
    expect(getThirdPartyWorkRuntime("nuphos")?.upstreamRepo).toBe("nuphos/nuphos");
    expect(getThirdPartyWorkRuntime("unknown")).toBeNull();
  });
});
