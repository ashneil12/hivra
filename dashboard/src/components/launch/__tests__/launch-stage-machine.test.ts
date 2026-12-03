import {
  initialLaunchStageState,
  transitionLaunchStage,
} from "../launch-stage-machine";

describe("launch-stage-machine", () => {
  test("walks happy path choose -> configure -> review -> launch -> ready", () => {
    let s = initialLaunchStageState();
    s = transitionLaunchStage(s, { type: "SELECT_PROFILE", profileId: "claude-code" });
    expect(s.stage).toBe("configure");
    s = transitionLaunchStage(s, { type: "PROCEED_TO_REVIEW" });
    expect(s.stage).toBe("review");
    s = transitionLaunchStage(s, { type: "SUBMIT_LAUNCH" });
    expect(s).toEqual({ stage: "launch", launchState: "submitting", profileId: "claude-code", error: null });
    s = transitionLaunchStage(s, { type: "LAUNCH_ACCEPTED" });
    expect(s.launchState).toBe("launching");
    s = transitionLaunchStage(s, { type: "LAUNCH_READY" });
    expect(s.launchState).toBe("ready");
  });

  test("prevents double submit and supports failure retry and back navigation", () => {
    let s = initialLaunchStageState();
    s = transitionLaunchStage(s, { type: "SUBMIT_LAUNCH" });
    expect(s.stage).toBe("choose");

    s = transitionLaunchStage(s, { type: "SELECT_PROFILE", profileId: "hermes" });
    s = transitionLaunchStage(s, { type: "SUBMIT_LAUNCH" });
    const dup = transitionLaunchStage(s, { type: "SUBMIT_LAUNCH" });
    expect(dup).toBe(s);

    s = transitionLaunchStage(s, { type: "LAUNCH_FAILED", error: "Host full" });
    expect(s.launchState).toBe("failed");
    expect(s.error).toBe("Host full");

    const retried = transitionLaunchStage(s, { type: "RETRY_LAUNCH" });
    expect(retried.launchState).toBe("submitting");
    expect(retried.error).toBeNull();

    const backed = transitionLaunchStage(s, { type: "GO_BACK" });
    expect(backed.stage).toBe("review");
    expect(backed.launchState).toBe("idle");
  });
});
