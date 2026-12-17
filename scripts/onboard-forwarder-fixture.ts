// Test-only: a Source repository's forwarder as GitHub reports it to the onboarding command, for the gh fake that
// `onboard-fixture.ts` builds: the default branch, other branches and their open pull requests.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

export const FORWARDER_PATH = ".github/workflows/factory-dispatch.yml";
export const TEMPLATE = await readFile(
  new URL("onboard/factory-dispatch.yml", import.meta.url),
  "utf8",
);
/** The `owner/repo` of a template's only GitHub API call, which must be a `factory.yml` dispatch. */
export function dispatchTarget(template = TEMPLATE) {
  const urls = template.match(/https:\/\/api\.github\.com\/[^']+/gu) ?? [];
  assert.equal(urls.length, 1, "the template makes one GitHub API call");
  const target =
    /^https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/actions\/workflows\/factory\.yml\/dispatches$/u.exec(
      urls[0] ?? "",
    )?.[1];
  assert.ok(target, `not a factory.yml dispatch: ${urls[0]}`);
  return target;
}
/** The default branch's commit in every fixture repository. */
export const HEAD = "c0ffee1234567890";

// gh's error for an HTTP failure, with the status the real runner parses from gh's output.
export function httpError(status: number, message: string) {
  return Object.assign(
    new Error(`gh api failed (exit 1): ${message} (HTTP ${status})`),
    { status },
  );
}

export interface ForwarderOptions {
  /** The forwarder on the default branch; the canonical template by default, `undefined` for none. */
  forwarder?: string | undefined;
  /** Branches other than the default one, by name, each with its forwarder (`undefined` for none). */
  branches?: Record<string, string | undefined>;
  /** Open pull requests, by head branch. */
  pulls?: string[];
  /** The repository's visibility as `repos/<repo>` reports it; private by default. */
  visibility?: "public" | "private";
}

// Reads answer from the repository's state and writes change it, so a second run sees the first run's writes.
export function forwarderState(
  repository: string,
  options: ForwarderOptions,
  refuse: (args: string[]) => boolean,
) {
  const files = new Map<string, string | undefined>([
    [HEAD, "forwarder" in options ? options.forwarder : TEMPLATE],
    ...Object.entries(options.branches ?? {}),
  ]);
  const pulls = (options.pulls ?? []).map((head, index) => ({
    number: 10 + index,
    head,
  }));
  const blobSha = (text: string) => `blob-${text.length}`;
  const body = (input: string | undefined) =>
    JSON.parse(input ?? "{}") as Record<string, string | undefined>;
  const handlers = {
    [`repos/${repository}/contents/${FORWARDER_PATH}`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      if (args.includes("PUT")) {
        const { branch = "", content = "", sha } = body(input);
        const current = files.get(branch);
        if (sha !== (current === undefined ? undefined : blobSha(current)))
          return httpError(409, "sha does not match");
        files.set(branch, Buffer.from(content, "base64").toString("utf8"));
        return { content: { path: FORWARDER_PATH } };
      }
      const ref = /\?ref=(.+)$/u.exec(args[1] ?? "")?.[1] ?? "";
      const text = files.get(decodeURIComponent(ref));
      if (text === undefined) return httpError(404, "Not Found");
      return {
        sha: blobSha(text),
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      };
    },
    [`repos/${repository}/git/refs`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const { ref = "", sha = "" } = body(input);
      const branch = ref.replace(/^refs\/heads\//u, "");
      if (files.has(branch)) return httpError(422, "Reference already exists");
      files.set(branch, files.get(sha));
      return { ref };
    },
    [`repos/${repository}/pulls`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const url = (number: number) =>
        `https://github.com/${repository}/pull/${number}`;
      if (args.includes("POST")) {
        const pull = {
          number: 10 + pulls.length,
          head: body(input).head ?? "",
        };
        pulls.push(pull);
        return { number: pull.number, html_url: url(pull.number) };
      }
      const head = /[?&]head=[^:&]+:([^&]+)/u.exec(args[1] ?? "")?.[1];
      return pulls
        .filter((pull) => pull.head === decodeURIComponent(head ?? ""))
        .map(({ number }) => ({ number, html_url: url(number) }));
    },
    // Matched last, and only exactly: every other call on the repository has its own handler above.
    [`repos/${repository}`]: (args: string[]) =>
      args.length === 2 && args[1] === `repos/${repository}`
        ? {
            default_branch: "main",
            private: (options.visibility ?? "private") === "private",
            visibility: options.visibility ?? "private",
          }
        : new Error(`unexpected gh call: ${args.join(" ")}`),
  };
  return { files, pulls, handlers };
}
