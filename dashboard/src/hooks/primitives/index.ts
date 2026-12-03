export { useLatestRef } from "./useLatestRef";
export {
  useInterval,
  useManagedTimeout,
  usePolling,
  useDebouncedTimer,
  type PollingOptions,
} from "./useManagedTimer";
export { useWindowEvent, useDocumentEvent } from "./useDomEvent";
export { useOncePerKey } from "./useOncePerKey";
export { useStateMachine, type StateTransition } from "./useStateMachine";
export {
  useMountedRef,
  usePrefersReducedMotion,
  useHoverGrace,
  useHitstopPress,
  useImpactFrame,
  useImpactOnValueTransition,
  useImpactOnTransition,
  useGraceCommit,
  type HoverGraceOptions,
  type ImpactTone,
  type GraceCommitOptions,
} from "./useTactile";
