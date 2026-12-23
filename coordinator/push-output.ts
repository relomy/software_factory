import { constants } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { redact } from "./redaction.ts";

const HOOK_OUTPUT_TAIL = "push-hook-output-tail.log";
export const PUSH_OUTPUT_TAIL = "push-output-tail.log";

export async function writeHookOutputTail(
  directory: string | undefined,
  tail: string | undefined,
) {
  return await writePrivateOutputTail(directory, HOOK_OUTPUT_TAIL, tail);
}

// Removes an earlier attempt's tails so no unreferenced output stays on disk. `rm` unlinks a symlink itself, never its target.
export async function removeOutputTails(directory: string | undefined) {
  if (!directory) return;
  for (const name of [HOOK_OUTPUT_TAIL, PUSH_OUTPUT_TAIL])
    // oxlint-disable-next-line eslint/no-await-in-loop -- Two fixed files; order does not matter.
    await rm(join(directory, name), { force: true });
}

export async function writePrivateOutputTail(
  directory: string | undefined,
  filename: string,
  tail: string | undefined,
) {
  if (!directory || !tail) return undefined;
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, filename);
  const output = await open(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await output.chmod(0o600);
    await output.writeFile(tail);
  } finally {
    await output.close();
  }
  return path;
}

export const OUTPUT_LIMIT = 8192;
// Redaction runs on a window wider than the retained bound, so a secret near the retained edge is whole when it is replaced.
const CAPTURE_LIMIT = OUTPUT_LIMIT * 8;
// Captures push output as a bounded window and yields a redacted tail of at most OUTPUT_LIMIT bytes.
export function createOutputTail() {
  let window = Buffer.alloc(0);
  let discarded = false;
  return {
    retain(chunk: Buffer) {
      window = Buffer.concat([window, chunk]);
      if (window.length > CAPTURE_LIMIT) {
        window = window.subarray(-CAPTURE_LIMIT);
        discarded = true;
      }
    },
    // The window may begin inside a secret. Drop everything up to the first line break; with no break, nothing is trusted.
    text() {
      if (!discarded) return window.toString("utf8");
      const lineBreak = window.findIndex((byte) => byte === 10 || byte === 13);
      return lineBreak < 0
        ? ""
        : window.subarray(lineBreak + 1).toString("utf8");
    },
    // Redacts the whole window first, then enforces the bound on the redacted text.
    // `secrets` is the writer session's list (token, auth header, decoded credential).
    redacted(secrets: readonly string[]) {
      const output = redact(this.text(), secrets);
      const bounded = Buffer.from(output).subarray(-OUTPUT_LIMIT);
      // Skip a partial UTF-8 character so decoding cannot expand the byte count.
      let start = 0;
      while (start < bounded.length && (bounded[start]! & 0xc0) === 0x80)
        start++;
      let result = bounded.subarray(start).toString("utf8");
      while (Buffer.byteLength(result) > OUTPUT_LIMIT)
        result = result.slice(result.codePointAt(0)! > 0xffff ? 2 : 1);
      return result;
    },
  };
}

// Only Git's and curl's own status forms count; a number elsewhere in the output (a progress percentage, a port) is not a status.
const HTTP_STATUS =
  /(?:\bHTTP\/\d(?:\.\d)?\s+|\berror: RPC failed; HTTP\s+|\bThe requested URL returned error:\s+)(\d{3})\b/u;
const CREDENTIAL_REJECTION =
  /authentication failed|invalid username or password|remote: Permission to \S+ denied to/iu;
// After an HTTP authentication challenge, Git can ask for replacement credentials without printing the status.
const UNATTENDED_HTTP_REJECTION =
  /^error: unable to read askpass response from '\/usr\/bin\/false'\r?\nfatal: could not read Username for 'https?:\/\/[^'\r\n]+': terminal prompts disabled\r?$/mu;

// Git's English messages for a network failure, each mapped to a fixed reason. Nothing of the output is kept.
const NETWORK_FAILURES: [RegExp, string][] = [
  [/could not resolve host/iu, "host could not be resolved"],
  [/connection refused/iu, "connection refused"],
  [/connection reset|connection was reset/iu, "connection reset"],
  [/timed out|timeout was reached/iu, "connection timed out"],
  // curl's wording for a refused or unreachable server, which it does not tell apart.
  [/could(?: not|n't) connect to server/iu, "could not connect to the server"],
  [
    /ssl certificate problem|ssl_error_syscall|ssl_connect:|tls connect error|gnutls_handshake\(\)|schannel:/iu,
    "TLS failure",
  ],
  [
    /remote end hung up unexpectedly|early eof|unexpected eof while reading|was not closed cleanly|rpc failed; curl (?:18|52|55|56)\b/iu,
    "connection closed by the remote",
  ],
];

/** The closed reason of a push GitHub refused because its commits touch a workflow file the App may not write. */
export const WORKFLOW_PUSH_REFUSED = "workflow push refused";
// GitHub's remote rejection text; the credential still works after it. Source: the refusal captured from a real run's
// first push, quoted in issue #1392 (relomy/factory_ops#326, run c6139075-b75f-4b42-acf5-881a3757c346):
// `[remote rejected] (refusing to allow a GitHub App to create or update workflow `.github/workflows/factory.yml` without `workflows` permission)`
// A rewording by GitHub falls back to the fatal path below, which ends GitHub access.
const WORKFLOW_REFUSAL =
  /refusing to allow a GitHub App to create or update workflow `[^`\n]*` without `workflows` permission/u;

// A closed status or credential reason from a Git transport failure that no hook rejected.
export function failureReason(text: string) {
  if (WORKFLOW_REFUSAL.test(text)) return WORKFLOW_PUSH_REFUSED;
  const status = HTTP_STATUS.exec(text)?.[1];
  if (status) return `HTTP status ${status}`;
  if (UNATTENDED_HTTP_REJECTION.test(text)) return "HTTP credential rejection";
  if (CREDENTIAL_REJECTION.test(text)) return "credential rejection";
  return NETWORK_FAILURES.find(([pattern]) => pattern.test(text))?.[1];
}

// A failed synchronous Git command may carry stderr as a Buffer. Only a closed reason leaves this boundary.
export function gitFailureReason(error: unknown) {
  if (!error || typeof error !== "object" || !("stderr" in error))
    return undefined;
  const { stderr } = error;
  return failureReason(
    Buffer.isBuffer(stderr)
      ? stderr.toString("utf8")
      : typeof stderr === "string"
        ? stderr
        : "",
  );
}
export function appendPushRejections(error: Error & { stdout?: unknown }) {
  if (!(error instanceof Error) || typeof error.stdout !== "string") return;
  const rejections = error.stdout
    .split("\n")
    .filter((line) => line.startsWith("!\t"));
  if (rejections.length) error.message += `\n${rejections.join("\n")}`;
}

// A 5xx, a network reason or no recognised reason may pass on its own; a credential or another HTTP status will not.
export function isRetryableReason(reason: string | undefined) {
  if (reason === undefined) return true;
  const status = /^HTTP status (\d{3})$/u.exec(reason)?.[1];
  if (status) return status.startsWith("5");
  return !/credential rejection$/u.test(reason);
}
