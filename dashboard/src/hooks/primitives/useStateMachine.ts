"use client";

import { useReducer } from "react";

export type StateTransition<S, E> = (state: S, event: E) => S;

export function useStateMachine<S, E>(
  transition: StateTransition<S, E>,
  initialState: S
): readonly [S, (event: E) => void] {
  const [state, dispatch] = useReducer(transition, initialState);
  return [state, dispatch] as const;
}
