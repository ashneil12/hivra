/**
 * Runs per-host work queues in parallel across distinct hosts while capping
 * both per-host concurrency and total global concurrency. Callers handle
 * per-item errors inside `worker` if they want failures isolated; an uncaught
 * throw from `worker` rejects the returned promise.
 */
export async function runByHostWithConcurrency<T>(
  items: readonly T[],
  getHostKey: (item: T) => string,
  worker: (item: T) => Promise<void>,
  options: {
    perHostConcurrency?: number;
    maxGlobalConcurrency?: number;
    shouldStop?: () => boolean;
  } = {},
): Promise<void> {
  const perHost = Math.max(1, Math.floor(options.perHostConcurrency ?? 2));
  const maxGlobal = Math.max(1, Math.floor(options.maxGlobalConcurrency ?? 8));
  const shouldStop = options.shouldStop ?? (() => false);

  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const key = getHostKey(item) || "__default__";
    let list = buckets.get(key);
    if (!list) {
      list = [];
      buckets.set(key, list);
    }
    list.push(item);
  }

  let activeGlobal = 0;
  const globalWaiters: Array<() => void> = [];
  const acquireGlobal = async () => {
    if (activeGlobal < maxGlobal) {
      activeGlobal += 1;
      return;
    }
    await new Promise<void>((resolve) => globalWaiters.push(resolve));
  };
  const releaseGlobal = () => {
    const next = globalWaiters.shift();
    if (next) {
      next();
      return;
    }
    activeGlobal -= 1;
  };

  await Promise.all(
    [...buckets.values()].map(async (queue) => {
      let cursor = 0;
      const laneCount = Math.min(perHost, queue.length);
      await Promise.all(
        Array.from({ length: laneCount }, async () => {
          while (cursor < queue.length && !shouldStop()) {
            const idx = cursor++;
            const item = queue[idx];
            await acquireGlobal();
            try {
              if (shouldStop()) break;
              await worker(item);
            } finally {
              releaseGlobal();
            }
          }
        }),
      );
    }),
  );
}
