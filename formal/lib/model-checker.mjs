/**
 * Deterministic explicit-state BFS model checker for Hivra concurrency,
 * retry, and lifecycle state machines.
 *
 * Explores every reachable state from initStates(), verifies safety invariants
 * on all states, step invariants on all transitions, and terminal invariants
 * on states with no further transitions, returning minimal shortest-path BFS
 * counterexample traces on any violation.
 */

function canonicalKey(state) {
  const sorted = {};
  for (const k of Object.keys(state).sort()) {
    sorted[k] = state[k];
  }
  return JSON.stringify(sorted);
}

function reconstructTrace(parentMap, endKey) {
  const trace = [];
  let cursor = endKey;
  while (cursor !== null) {
    const entry = parentMap.get(cursor);
    if (!entry) break;
    trace.push({ action: entry.action, state: entry.state });
    cursor = entry.parentKey;
  }
  return trace.reverse();
}

export function checkModel(model, options = {}) {
  const maxStates = options.maxStates ?? 50_000;
  const visited = new Set();
  const parentMap = new Map();
  const queue = [];

  const invariants = model.invariants ?? [];
  const stepInvariants = model.stepInvariants ?? [];
  const terminalInvariants = model.terminalInvariants ?? [];

  for (const init of model.initStates()) {
    const key = canonicalKey(init);
    if (visited.has(key)) continue;
    visited.add(key);
    parentMap.set(key, { parentKey: null, action: "INIT", state: init });
    queue.push({ key, state: init });
  }

  let transitionsExplored = 0;
  let terminalStatesChecked = 0;

  for (let head = 0; head < queue.length; head += 1) {
    if (visited.size > maxStates) {
      throw new Error(`Model "${model.name}" exceeded maxStates=${maxStates}`);
    }
    const { key, state } = queue[head];

    for (const inv of invariants) {
      if (!inv.check(state)) {
        return {
          ok: false,
          model: model.name,
          violatedInvariant: inv.name,
          kind: "safety",
          statesExplored: visited.size,
          transitionsExplored,
          counterexample: reconstructTrace(parentMap, key),
        };
      }
    }

    const nextSteps = model.transitions(state);
    if (nextSteps.length === 0) {
      terminalStatesChecked += 1;
      for (const inv of terminalInvariants) {
        if (!inv.check(state)) {
          return {
            ok: false,
            model: model.name,
            violatedInvariant: inv.name,
            kind: "terminal",
            statesExplored: visited.size,
            transitionsExplored,
            counterexample: reconstructTrace(parentMap, key),
          };
        }
      }
      continue;
    }

    for (const step of nextSteps) {
      transitionsExplored += 1;
      for (const inv of stepInvariants) {
        if (!inv.check(state, step.action, step.next)) {
          const trace = reconstructTrace(parentMap, key);
          trace.push({ action: step.action, state: step.next });
          return {
            ok: false,
            model: model.name,
            violatedInvariant: inv.name,
            kind: "step",
            statesExplored: visited.size,
            transitionsExplored,
            counterexample: trace,
          };
        }
      }

      const nextKey = canonicalKey(step.next);
      if (!visited.has(nextKey)) {
        visited.add(nextKey);
        parentMap.set(nextKey, { parentKey: key, action: step.action, state: step.next });
        queue.push({ key: nextKey, state: step.next });
      }
    }
  }

  return {
    ok: true,
    model: model.name,
    statesExplored: visited.size,
    transitionsExplored,
    terminalStatesChecked,
  };
}

export function formatCounterexample(result) {
  if (result.ok) {
    return `PASS ${result.model} (states=${result.statesExplored}, transitions=${result.transitionsExplored}, terminals=${result.terminalStatesChecked})`;
  }
  const lines = [
    `FAIL ${result.model}: violated ${result.kind} invariant "${result.violatedInvariant}" after exploring ${result.statesExplored} states`,
    "Counterexample trace:",
  ];
  for (let i = 0; i < result.counterexample.length; i += 1) {
    const step = result.counterexample[i];
    lines.push(`  [${i}] ${step.action} -> ${JSON.stringify(step.state)}`);
  }
  return lines.join("\n");
}
