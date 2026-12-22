// The abort of a run that is stopped from outside: SIGINT, SIGTERM or the run's overall deadline. One definition for
// every command that supervises a run (Review, Implement and `update-branch`), so a cancelled or overlong run is
// stopped the same way. The caller passes `signal` to the work, which stops its child processes, and calls `dispose`
// when the run ends, which removes the handlers and the timer.
import { withStopCode } from "./stop-code.ts";

export type StopSignal = "SIGINT" | "SIGTERM";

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
    controller.abort(new Error(`Received ${signal}`));
  };
  const onInterrupt = received("SIGINT");
  const onTerminate = received("SIGTERM");
  process.once("SIGINT", onInterrupt);
  process.once("SIGTERM", onTerminate);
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
    },
  };
}
