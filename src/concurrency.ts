// Marks a slot whose work was never started because `shouldStop` was already
// raised when a worker reached for it. Private to this module, so no caller can
// produce a result that collides with it.
const unstarted = Symbol("unstarted");

/**
 * Run `worker` over `values` with at most `limit` in flight.
 *
 * `shouldStop` is consulted immediately before each unit of work is picked up:
 * once it returns true, no further unit is started, while everything already in
 * flight runs to completion and keeps its result. The returned array therefore
 * holds the results of the units that actually ran, in input order, and is
 * shorter than `values` exactly when a stop cut the batch short.
 */
export const mapConcurrent = async <T, R>(
  values: readonly T[],
  limit: number,
  worker: (value: T) => Promise<R>,
  shouldStop?: () => boolean,
): Promise<R[]> => {
  const results = new Array<R | typeof unstarted>(values.length).fill(unstarted);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, values.length) }, async () => {
      while (cursor < values.length) {
        if (shouldStop?.()) return;
        const index = cursor++;
        results[index] = await worker(values[index]!);
      }
    }),
  );
  return results.filter((result): result is R => result !== unstarted);
};
