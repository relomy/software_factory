import { constants } from "node:fs";
import { chmod, mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";

const HOOK_OUTPUT_TAIL = "push-hook-output-tail.log";
export const PUSH_OUTPUT_TAIL = "push-output-tail.log";

export async function writeHookOutputTail(
  directory: string | undefined,
  tail: string | undefined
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
  tail: string | undefined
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
    0o600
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
const REDACTED = "[REDACTED]";
const TOKEN_PATTERN =
  /(?:gh[pousr]_|github_pat_)(?:[A-Za-z0-9_-]|\.(?=[A-Za-z0-9_-])){20,}/giu;
// Base64 of `x-access-token:` at the start of an encoded credential.
const BASIC_CREDENTIAL_PREFIX = "eC1hY2Nlc3MtdG9rZW46";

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
    redacted(env: NodeJS.ProcessEnv) {
      const authorization = env.GIT_CONFIG_VALUE_2?.replace(
        /^Authorization:\s*/iu,
        ""
      );
      const credential = authorization?.startsWith("Basic ")
        ? Buffer.from(authorization.slice(6), "base64")
            .toString("utf8")
            .split(":")
            .slice(1)
            .join(":")
        : undefined;
      let output = this.text();
      for (const secret of [
        env.FACTORY_WRITER_TOKEN,
        authorization,
        credential,
      ].filter(Boolean) as string[])
        output = output.replaceAll(secret, REDACTED);
      output = output
        .replace(/(Authorization:\s*)[^\r\n]+/giu, `$1${REDACTED}`)
        // Userinfo runs to the last `@` in the URL token, so a `/` or `@` inside a password is redacted too.
        .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)\S*@/giu, `$1${REDACTED}@`)
        // No word boundaries: a token glued to other text is still a token. A stateless `ghs_` token is JWT-like, so `-` and an inner `.` belong to it; a `.` counts only when a token character follows, so a sentence's final period is kept.
        .replace(TOKEN_PATTERN, REDACTED)
        .replace(
          new RegExp(`${BASIC_CREDENTIAL_PREFIX}[A-Za-z0-9+/_=-]*`, "gu"),
          REDACTED
        );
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

// A closed status or credential reason from a Git transport failure that no hook rejected.
export function failureReason(text: string) {
  const status = HTTP_STATUS.exec(text)?.[1];
  if (status) return `HTTP status ${status}`;
  if (UNATTENDED_HTTP_REJECTION.test(text)) return "HTTP credential rejection";
  if (CREDENTIAL_REJECTION.test(text)) return "credential rejection";
  return undefined;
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
        : ""
  );
}
export function appendPushRejections(error: Error & { stdout?: unknown }) {
  if (!(error instanceof Error) || typeof error.stdout !== "string") return;
  const rejections = error.stdout
    .split("\n")
    .filter((line) => line.startsWith("!\t"));
  if (rejections.length) error.message += `\n${rejections.join("\n")}`;
}
