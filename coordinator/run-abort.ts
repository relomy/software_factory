// The abort of a run that is stopped from outside: SIGINT, SIGTERM or the run's overall deadline. One definition for
// every command that supervises a run (Review, Implement and `update-branch`), so a cancelled or overlong run is
// stopped the same way. Explore has its own handlers (`installExploreInterrupt` in `explore.ts`), which cover its lease
// wait and its admission too; it uses only `claimProcessExit` from here. The caller passes `signal` to the work, which stops its child processes, and calls `dispose`
// when the run ends, which removes the handlers and the timer.
import { withStopCode } from "./stop-code.ts";

// Sandcastle's own SIGINT and SIGTERM handler (patched, `coordinator/patches/`, docs/coordinator/run-ends.md) runs its
// teardowns and ends the process at once. While this count is above zero it still runs them but leaves the exit to the
// coordinator, whose cleanup is asynchronous. A count on `globalThis` and not a listener check: a `once` listener is
// removed before Sandcastle's handler runs.
const OWNS_EXIT = Symbol.for("software-factory.coordinator-owns-exit");

/** Claims the process exit from Sandcastle's signal handler until the returned function is called. */
export function claimProcessExit() {
  const count = () => {
    const value: unknown = Object.getOwnPropertyDescriptor(
      globalThis,
      OWNS_EXIT,
    )?.value;
    return typeof value === "number" ? value : 0;
  };
  const set = (value: number) =>
    Object.defineProperty(globalThis, OWNS_EXIT, {
      value,
      writable: true,
      configurable: true,
    });
  set(count() + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    set(count() - 1);
  };
}

export type StopSignal = "SIGINT" | "SIGTERM";

/** What a stopped run's comment says can send the signal: who sent it is not known. */
export const STOP_SIGNAL_SENDERS =
  "A cancelled Actions run, a host shutdown or a runner restart can send that signal.";

// How many `cause` links `stopSignalOf` follows, so a cyclic chain ends.
const CAUSE_DEPTH_LIMIT = 5;

/** The signal that stopped the run, when a thrown value is the abort it caused (itself or its `cause`): marked where
 * it was aborted, never read from the message. */
export function stopSignalOf(error: unknown): StopSignal | undefined {
  for (
    let current = error, depth = 0;
    current instanceof Error && depth < CAUSE_DEPTH_LIMIT;
    current = current.cause, depth += 1
  ) {
    if ("stopSignal" in current) {
      const { stopSignal } = current;
      if (stopSignal === "SIGINT" || stopSignal === "SIGTERM")
        return stopSignal;
    }
  }
  return undefined;
}

/** The end detail that says a signal stopped the run, from the thrown value or abort reason; empty for any other. */
export function stopSignalDetails(error: unknown) {
  const stopSignal = stopSignalOf(error);
  return stopSignal ? { stopSignal } : {};
}

export function installRunAbort({
  deadlineMinutes,
  onSignal,
}: {
  deadlineMinutes: number;
  /** Told which signal arrived, before the work is aborted; for the run's diagnostics. */
  onSignal?: (signal: StopSignal) => void;
}) {
  const controller = new AbortController();
  const received = (signal: StopSignal) => () => {
    onSignal?.(signal);
    controller.abort(
      Object.assign(new Error(`Received ${signal}`), { stopSignal: signal }),
    );
  };
  const onInterrupt = received("SIGINT");
  const onTerminate = received("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
  const releaseExit = claimProcessExit();
  const deadline = setTimeout(
    () =>
      controller.abort(
        withStopCode(new Error("Run exceeded its deadline"), "timeout"),
      ),
    deadlineMinutes * 60_000,
  );
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(deadline);
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
      releaseExit();
    },
  };
}
