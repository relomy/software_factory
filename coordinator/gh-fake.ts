// The fake `gh` command runner shared by the tests of `coordinator/gh.mjs`: replies are matched by a substring of the
// joined arguments, and every call is recorded. Not a test file.

/** What a call passes the fake, as far as a test reads it. */
interface FakeGhOptions {
  env?: Record<string, string>;
  input?: string;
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
export function fakeGh(handlers: Record<string, FakeGhReply> = {}) {
  const calls: FakeGhCall[] = [];
  const gh = async (args: string[], options: FakeGhOptions = {}) => {
    calls.push({ args, env: options.env, input: options.input });
    const key = args.join(" ");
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
