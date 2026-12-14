// Time budgets for tests that must fail an assertion when the code under test
// hangs, yet must not fail when the shared CI host is merely slow.
//
// A mutation run (Stryker via scripts/mutation-node-runner.ts, which sets
// MUTATION_COVERAGE_DIRECTORY) can create a mutant that hangs the subject. Its
// hang must fail an assertion before Stryker's own timeout, which is never
// credited as a kill, so a mutation run keeps tight bounds and a latch: after
// the first hang every later call fails at once, so a hung mutant costs one
// bound, not one per test.
//
// An ordinary run has no mutants. It runs on a busy shared host, where spawning
// `npm` alone has taken several seconds, so it gets one generous bound below the
// 90 s default per-test timeout and no latch: one slow call is one failure.
// See docs/TESTING.md, "Unit-test time budgets".

export interface HangBounds {
  /** Wrap an async operation so a hang rejects instead of stalling the test. */
  bounded<Args extends unknown[], Result>(
    operation: (...args: Args) => Promise<Result>,
    tightMilliseconds?: number,
  ): (...args: Args) => Promise<Result>;
  /** Test options (`{ timeout }`) for a test that awaits only bounded calls. */
  quick: { timeout: number };
  /** Runtime deadline for a spawned command that is expected to finish. */
  commandDeadline: number;
}

export interface HangBoundsOptions {
  env?: Record<string, string | undefined>;
  ordinaryMilliseconds?: number;
}

const tightCallMilliseconds = 2000;
const tightTestMilliseconds = 8000;
const ordinaryCallMilliseconds = 50_000;
const ordinaryTestMilliseconds = 80_000;
const commandDeadlineMilliseconds = 30_000;

export function hangBounds({
  env = process.env,
  ordinaryMilliseconds = ordinaryCallMilliseconds,
}: HangBoundsOptions = {}): HangBounds {
  const mutation = Boolean(env["MUTATION_COVERAGE_DIRECTORY"]);
  let hung = false;
  return {
    bounded(operation, tightMilliseconds = tightCallMilliseconds) {
      const milliseconds = mutation ? tightMilliseconds : ordinaryMilliseconds;
      return (...args) => {
        if (mutation && hung)
          return Promise.reject(new Error("an earlier call hung"));
        let timer: NodeJS.Timeout | undefined;
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            hung = true;
            reject(new Error(`hung after ${milliseconds}ms`));
          }, milliseconds);
        });
        return Promise.race([operation(...args), deadline]).finally(() =>
          clearTimeout(timer),
        );
      };
    },
    quick: {
      timeout: mutation ? tightTestMilliseconds : ordinaryTestMilliseconds,
    },
    commandDeadline: commandDeadlineMilliseconds,
  };
}
