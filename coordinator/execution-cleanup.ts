import { errorMessageText } from "./error-output.ts";
// Reuse Explore's existing 30-second cleanup/publication window. Cleanup gets its own
// window after cancellation, never the already-aborted execution signal. Expiry is
// uncertainty, not evidence of exit. Cache the outcome: a later no-op close cannot
// turn a failure (or an in-flight timeout) into successful cleanup.
export const CLEANUP_TIMEOUT_MS = 30_000;
// The options a runner's `close` receives.
export interface CloseOptions {
  discard?: boolean;
}

export interface ClosableExecution {
  close?(options?: CloseOptions): unknown;
}

const outcomes = new WeakMap<ClosableExecution, Promise<void>>();

export function closeExecution(
  runner: (ClosableExecution & object) | null | undefined,
  options?: CloseOptions,
): Promise<void> {
  if (!runner) return Promise.resolve();
  if (!outcomes.has(runner)) {
    outcomes.set(
      runner,
      (async () => {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.resolve().then(() => runner.close?.(options)),
            new Promise((_, reject) => {
              timer = setTimeout(
                () =>
                  reject(
                    new Error(
                      `Execution cleanup exceeded ${CLEANUP_TIMEOUT_MS}ms; termination is unconfirmed`,
                    ),
                  ),
                CLEANUP_TIMEOUT_MS,
              );
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      })(),
    );
  }
  return outcomes.get(runner)!;
}

export function retainExecutionLease(
  lock: { cleanupError?: string },
  error: unknown,
): void {
  lock.cleanupError = `${errorMessageText(error)}. Lease retained: verify the previous execution and all its children stopped before manually removing active-task.lock; keep work and evidence.`;
}
