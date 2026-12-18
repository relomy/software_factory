import {
  safeApiOperation,
  toleratedFailure,
  type WriterFailureInput,
} from "./writer-failure.ts";

// The fake `gh` command runner shared by the tests of `coordinator/gh.ts`: replies are matched by a substring of the
// joined arguments, and every call is recorded. Not a test file.

/** What a call passes the fake, as far as a test reads it. */
interface FakeGhOptions {
  env?: Record<string, string>;
  input?: string;
  /** The call site's constant operation label, as the App session reads it. */
  operation?: string;
  /** The activity label a label call names, as the App session reads it. */
  activityLabel?: string;
}

/** Options of `fakeGh` itself. */
interface FakeGhSettings {
  /**
   * Keep answering after a failed call, as an operator's own `gh` login does. By default the fake stops as the App
   * session does (`guardedGh`): a failure the session does not tolerate (`toleratedFailure`) rejects every later call.
   */
  keepsGoingAfterFailure?: boolean;
}

/** A recorded call. */
interface FakeGhCall {
  args: string[];
  env: Record<string, string> | undefined;
  input: string | undefined;
}

/** A reply: stdout as a string, a value sent as JSON, an error to throw, or a function of the call that gives one. */
type FakeGhReply =
  | string
  | Error
  | readonly unknown[]
  | Record<string, unknown>
  | ((args: string[], options: FakeGhOptions) => unknown);

// Fake gh: a command runner `(args, { env, input }) -> stdout`. No real gh, no network.
export function fakeGh(
  handlers: Record<string, FakeGhReply> = {},
  { keepsGoingAfterFailure = false }: FakeGhSettings = {},
) {
  const calls: FakeGhCall[] = [];
  let stoppedAfter: string | undefined;
  const gh = async (args: string[], options: FakeGhOptions = {}) => {
    calls.push({ args, env: options.env, input: options.input });
    const key = args.join(" ");
    if (stoppedAfter !== undefined)
      throw new Error(
        `fakeGh stopped after the failed call "${stoppedAfter}", as the App session does: this call "${key}" is refused. Pass { keepsGoingAfterFailure: true } to fakeGh only if the test is about an operator's own gh login or only about the failed call.`,
      );
    try {
      return await answer(key, args, options);
    } catch (error) {
      const operation = safeApiOperation(args, options.operation);
      if (
        !keepsGoingAfterFailure &&
        !toleratedFailure(
          error as WriterFailureInput,
          operation,
          options.activityLabel,
        )
      )
        stoppedAfter = key;
      throw error;
    }
  };
  const answer = async (
    key: string,
    args: string[],
    options: FakeGhOptions,
  ) => {
    for (const [pattern, reply] of Object.entries(handlers)) {
      if (key.includes(pattern)) {
        const value =
          typeof reply === "function" ? reply(args, options) : reply;
        if (value instanceof Error) throw value;
        return typeof value === "string" ? value : JSON.stringify(value);
      }
    }
    throw new Error(`unexpected gh call: ${key}`);
  };
  gh.calls = calls;
  return gh;
}
