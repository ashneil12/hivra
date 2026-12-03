/**
 * Runs per-host work queues in parallel across distinct hosts while capping
 * concurrent operations on any single host. Preserves per-item failure isolation
 * and honours an optional cooperative stop predicate (e.g. soft deadline or
 * restart cap).
 */
export async function runByHostWithConcurrency<T>(
  items: readonly T[],
  getHostKey: (item: T) => string,
  worker: (item: T) => Promise<void>,
  options: {
    perHostConcurrency?: number;
    shouldStop?: () => boolean;
  } = {},
): Promise<void> {
  const perHost = Math.max(1, Math.floor(options.perHostConcurrency ?? 2));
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

  await Promise.all(
    [...buckets.values()].map(async (queue) => {
      let cursor = 0;
      const laneCount = Math.min(perHost, queue.length);
      await Promise.all(
        Array.from({ length: laneCount }, async () => {
          while (cursor < queue.length && !shouldStop()) {
            const idx = cursor++;
            const item = queue[idx];
            if (shouldStop()) break;
            await worker(item);
          }
        }),
      );
    }),
  );
}
