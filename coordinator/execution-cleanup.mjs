// Reuse Explore's existing 30-second cleanup/publication window. Cleanup gets its own
// window after cancellation, never the already-aborted execution signal. Expiry is
// uncertainty, not evidence of exit. Cache the outcome: a later no-op close cannot
// turn a failure (or an in-flight timeout) into successful cleanup.
export const CLEANUP_TIMEOUT_MS = 30_000;
const outcomes = new WeakMap();

export function closeExecution(runner, options) {
  if (!runner) return Promise.resolve();
  if (!outcomes.has(runner)) {
    outcomes.set(
      runner,
      (async () => {
        let timer;
        try {
          await Promise.race([
            Promise.resolve().then(() => runner.close?.(options)),
            new Promise((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `Execution cleanup exceeded ${CLEANUP_TIMEOUT_MS}ms; termination is unconfirmed`
                    )
                  ),
                CLEANUP_TIMEOUT_MS
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      })()
    );
  }
  return outcomes.get(runner);
}

export function retainExecutionLease(lock, error) {
  lock.cleanupError = `${error instanceof Error ? error.message : String(error)}. Lease retained: verify the previous execution and all its children stopped before manually removing active-task.lock; keep work and evidence.`;
}
