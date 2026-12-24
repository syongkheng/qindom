/**
 * In-process mutex per key: `lock(key, task)` runs tasks with the same key one after another.
 * Only meaningful while the API is a single process.
 */
export function createKeyedLock() {
  const tails = new Map<string, Promise<unknown>>();
  return function lock<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (tails.get(key) ?? Promise.resolve()).then(task);
    const tail = run
      .catch(() => {}) // the caller gets the error from `run`; the queue just moves on
      .then(() => {
        if (tails.get(key) === tail) tails.delete(key);
      });
    tails.set(key, tail);
    return run;
  };
}
