export type LaunchStage = "choose" | "configure" | "review" | "launch";
export type LaunchOutcome = "idle" | "submitting" | "launching" | "ready" | "failed";

export interface LaunchStageState {
  stage: LaunchStage;
  launchState: LaunchOutcome;
  profileId: string | null;
  error: string | null;
}

export type LaunchStageEvent =
  | { type: "SELECT_PROFILE"; profileId: string }
  | { type: "PROCEED_TO_REVIEW" }
  | { type: "GO_BACK" }
  | { type: "SUBMIT_LAUNCH" }
  | { type: "LAUNCH_ACCEPTED" }
  | { type: "LAUNCH_READY" }
  | { type: "LAUNCH_FAILED"; error: string }
  | { type: "RETRY_LAUNCH" }
  | { type: "RESET" };

export function initialLaunchStageState(): LaunchStageState {
  return {
    stage: "choose",
    launchState: "idle",
    profileId: null,
    error: null,
  };
}

export function transitionLaunchStage(
  state: LaunchStageState,
  event: LaunchStageEvent
): LaunchStageState {
  switch (event.type) {
    case "SELECT_PROFILE":
      return {
        stage: "configure",
        launchState: "idle",
        profileId: event.profileId,
        error: null,
      };
    case "PROCEED_TO_REVIEW":
      if (!state.profileId || state.stage === "launch") return state;
      return { ...state, stage: "review", error: null };
    case "GO_BACK":
      if (state.stage === "review") return { ...state, stage: "configure", error: null };
      if (state.stage === "configure") return { ...state, stage: "choose", error: null };
      if (state.stage === "launch" && state.launchState === "failed") {
        return { ...state, stage: "review", launchState: "idle", error: null };
      }
      return state;
    case "SUBMIT_LAUNCH":
      if (!state.profileId) return state;
      if (state.launchState === "submitting" || state.launchState === "launching") {
        return state;
      }
      return { ...state, stage: "launch", launchState: "submitting", error: null };
    case "LAUNCH_ACCEPTED":
      if (state.stage !== "launch" || state.launchState !== "submitting") return state;
      return { ...state, launchState: "launching", error: null };
    case "LAUNCH_READY":
      if (state.stage !== "launch") return state;
      return { ...state, launchState: "ready", error: null };
    case "LAUNCH_FAILED":
      if (state.stage !== "launch") return state;
      return { ...state, launchState: "failed", error: event.error };
    case "RETRY_LAUNCH":
      if (state.stage !== "launch" || state.launchState !== "failed" || !state.profileId) {
        return state;
      }
      return { ...state, launchState: "submitting", error: null };
    case "RESET":
      return initialLaunchStageState();
  }
}
