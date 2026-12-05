import { AsyncLocalStorage } from "node:async_hooks";

export type DeferredDispatchCallback = () => Promise<void> | void;

interface DispatchScope {
  callbacks: DeferredDispatchCallback[];
}

const storage = new AsyncLocalStorage<DispatchScope>();

/**
 * Registers a side-effect callback (e.g., notifying a connected host or relay).
 * Inside runWithAfterCommitDispatch(), callbacks are buffered and executed only
 * after the transaction callback resolves. If the transaction throws, buffered
 * callbacks are discarded so rolled-back writes never trigger remote commands.
 */
export function enqueueAfterCommit(callback: DeferredDispatchCallback): void {
  const scope = storage.getStore();
  if (!scope) {
    void Promise.resolve()
      .then(callback)
      .catch(() => undefined);
    return;
  }
  scope.callbacks.push(callback);
}

export async function runWithAfterCommitDispatch<T>(
  work: () => Promise<T>,
  options: { onDispatchError?: (error: unknown) => void } = {},
): Promise<T> {
  const parent = storage.getStore();
  if (parent) {
    const childScope: DispatchScope = { callbacks: [] };
    const result = await storage.run(childScope, work);
    parent.callbacks.push(...childScope.callbacks);
    return result;
  }
  const scope: DispatchScope = { callbacks: [] };
  const result = await storage.run(scope, work);
  for (const callback of scope.callbacks) {
    try {
      await callback();
    } catch (error) {
      if (options.onDispatchError) {
        options.onDispatchError(error);
      }
    }
  }
  return result;
}
