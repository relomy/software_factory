// Test-only: a Source repository's forwarder as GitHub reports it to the onboarding command, for the gh fake that
// `onboard-fixture.ts` builds: the default branch, other branches and their open pull requests. Every branch is a
// commit in a small graph, so the Git data API and the compare endpoint answer as GitHub does, and a request
// GitHub would refuse is refused here too (422), with the body shapes of the REST reference.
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
/** The other file every tree in the fake holds, so a tree built from another keeps it. */
const README = "# served\n";

// gh's error for an HTTP failure, with the status the real runner parses from gh's output.
export function httpError(status: number, message: string) {
  return Object.assign(
    new Error(`gh api failed (exit 1): ${message} (HTTP ${status})`),
    { status },
  );
}

// GitHub's answer to a request whose body it does not accept.
const invalid = (message: string) =>
  httpError(422, `Validation Failed: ${message}`);

export interface ForwarderOptions {
  /** The forwarder on the default branch; the canonical template by default, `undefined` for none. */
  forwarder?: string | undefined;
  /**
   * Branches other than the default one, by name, each with its forwarder (`undefined` for none). Their history is
   * unrelated to the default branch's: a leftover branch, left behind by a squash merge, that is behind it.
   */
  branches?: Record<string, string | undefined>;
  /** Branches built on the default branch's head, by name: they contain its commit, with the forwarder given. */
  aheadBranches?: Record<string, string | undefined>;
  /** Open pull requests, by head branch. */
  pulls?: string[];
  /** The repository's visibility as `repos/<repo>` reports it; private by default. */
  visibility?: "public" | "private";
}

/** A commit as the fake keeps it: its tree, its parents, and its message. */
export interface StoredCommit {
  tree: string;
  parents: string[];
  message: string;
}

// Reads answer from the repository's state and writes change it, so a second run sees the first run's writes.
export function forwarderState(
  repository: string,
  options: ForwarderOptions,
  refuse: (args: string[]) => boolean,
) {
  const trees = new Map<string, Map<string, string>>();
  const commits = new Map<string, StoredCommit>();
  const refs = new Map<string, string>();
  // The forwarder's text at each ref, and at the default branch's head: what the contents API reads.
  const files = new Map<string, string | undefined>();
  let made = 0;
  const id = (kind: string) => {
    made += 1;
    return `${kind}-${made}`;
  };
  // A tree of the base tree's entries, with the forwarder set (or removed when `undefined`).
  const treeWith = (
    base: string | undefined,
    forwarder: string | undefined,
  ) => {
    const entries = new Map<string, string>(
      trees.get(base ?? "") ?? [["README.md", README]],
    );
    if (forwarder === undefined) entries.delete(FORWARDER_PATH);
    else entries.set(FORWARDER_PATH, forwarder);
    const sha = id("tree");
    trees.set(sha, entries);
    return sha;
  };
  const commit = (tree: string, parents: string[], message: string) => {
    const sha = id("commit");
    commits.set(sha, { tree, parents, message });
    return sha;
  };
  const textAt = (sha: string) => {
    const tree = commits.get(sha)?.tree;
    return tree === undefined
      ? undefined
      : trees.get(tree)?.get(FORWARDER_PATH);
  };
  // A ref name or a commit sha, as the contents and compare endpoints take them.
  const resolve = (ref: string) => (commits.has(ref) ? ref : refs.get(ref));
  const ancestors = (sha: string, seen = new Set<string>()) => {
    if (!seen.has(sha)) {
      seen.add(sha);
      for (const parent of commits.get(sha)?.parents ?? [])
        ancestors(parent, seen);
    }
    return seen;
  };
  const sync = () => {
    files.clear();
    files.set(HEAD, textAt(HEAD));
    for (const [name, sha] of refs) files.set(name, textAt(sha));
  };

  commits.set(HEAD, {
    tree: treeWith(
      undefined,
      "forwarder" in options ? options.forwarder : TEMPLATE,
    ),
    parents: [],
    message: "",
  });
  refs.set("main", HEAD);
  for (const [name, forwarder] of Object.entries(options.branches ?? {}))
    refs.set(name, commit(treeWith(undefined, forwarder), [], ""));
  for (const [name, forwarder] of Object.entries(options.aheadBranches ?? {}))
    refs.set(name, commit(treeWith(undefined, forwarder), [HEAD], ""));
  sync();

  // The request path, the call's only `repos/` argument.
  const pathOf = (args: string[]) =>
    args.find((arg) => arg.startsWith("repos/")) ?? "";
  const body = (input: string | undefined) =>
    JSON.parse(input ?? "{}") as Record<string, unknown>;
  const blobSha = (text: string) => `blob-${text.length}`;
  const pulls = (options.pulls ?? []).map((head, index) => ({
    number: 10 + index,
    head,
  }));
  const url = (number: number) =>
    `https://github.com/${repository}/pull/${number}`;

  const handlers = {
    [`repos/${repository}/contents/${FORWARDER_PATH}`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      if (args.includes("PUT")) {
        const { branch, content, sha, message } = body(input) as Record<
          string,
          string | undefined
        >;
        const tip = refs.get(branch ?? "");
        if (tip === undefined) return httpError(404, "Branch not found");
        const current = textAt(tip);
        if (sha !== (current === undefined ? undefined : blobSha(current)))
          return httpError(409, "sha does not match");
        const text = Buffer.from(content ?? "", "base64").toString("utf8");
        const tree = treeWith(commits.get(tip)?.tree, text);
        refs.set(branch ?? "", commit(tree, [tip], message ?? ""));
        sync();
        return { content: { path: FORWARDER_PATH } };
      }
      const ref = decodeURIComponent(
        /\?ref=(.+)$/u.exec(pathOf(args))?.[1] ?? "",
      );
      const sha = resolve(ref);
      const text = sha === undefined ? undefined : textAt(sha);
      if (text === undefined) return httpError(404, "Not Found");
      return {
        sha: blobSha(text),
        encoding: "base64",
        content: Buffer.from(text).toString("base64"),
      };
    },
    [`repos/${repository}/git/ref/`]: (args: string[]) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const name = pathOf(args).slice(
        `repos/${repository}/git/ref/heads/`.length,
      );
      const sha = refs.get(name);
      if (sha === undefined) return httpError(404, "Not Found");
      return { ref: `refs/heads/${name}`, object: { sha, type: "commit" } };
    },
    [`repos/${repository}/git/refs`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const { ref, sha, force = false } = body(input);
      if (typeof sha !== "string" || !commits.has(sha))
        return invalid("sha does not exist");
      if (typeof force !== "boolean") return invalid("force must be a boolean");
      if (args.includes("PATCH")) {
        const name = pathOf(args).slice(
          `repos/${repository}/git/refs/heads/`.length,
        );
        const current = refs.get(name);
        if (current === undefined) return httpError(404, "Not Found");
        if (!force && !ancestors(sha).has(current))
          return httpError(422, "Update is not a fast forward");
        refs.set(name, sha);
        sync();
        return { ref: `refs/heads/${name}`, object: { sha, type: "commit" } };
      }
      if (typeof ref !== "string" || !ref.startsWith("refs/heads/"))
        return invalid("ref must be refs/heads/<name>");
      const name = ref.slice("refs/heads/".length);
      if (refs.has(name)) return httpError(422, "Reference already exists");
      refs.set(name, sha);
      sync();
      return { ref, object: { sha, type: "commit" } };
    },
    [`repos/${repository}/git/commits`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      if (args.includes("POST")) {
        const { message, tree, parents } = body(input);
        if (typeof message !== "string") return invalid("message is required");
        if (typeof tree !== "string" || !trees.has(tree))
          return invalid("tree does not exist");
        if (
          !Array.isArray(parents) ||
          !parents.every(
            (parent) => typeof parent === "string" && commits.has(parent),
          )
        )
          return invalid("parents must be commits");
        return { sha: commit(tree, parents as string[], message) };
      }
      const sha = pathOf(args).slice(`repos/${repository}/git/commits/`.length);
      const stored = commits.get(sha);
      if (stored === undefined) return httpError(404, "Not Found");
      return { sha, tree: { sha: stored.tree } };
    },
    [`repos/${repository}/git/trees`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const { base_tree: base, tree } = body(input);
      if (typeof base !== "string" || !trees.has(base))
        return invalid("base_tree does not exist");
      if (!Array.isArray(tree))
        return invalid("tree must be a list of entries");
      const entries = new Map<string, string>(trees.get(base));
      for (const entry of tree as unknown[]) {
        const { path, mode, type, content } = entry as Record<string, unknown>;
        if (path !== FORWARDER_PATH)
          return invalid("the fake takes the forwarder path only");
        if (mode !== "100644") return invalid("mode must be 100644");
        if (type !== "blob") return invalid("type must be blob");
        if (typeof content !== "string") return invalid("content must be text");
        entries.set(path, content);
      }
      const sha = id("tree");
      trees.set(sha, entries);
      return { sha };
    },
    [`repos/${repository}/compare/`]: (args: string[]) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      const [base = "", head = ""] = pathOf(args)
        .slice(`repos/${repository}/compare/`.length)
        .split("...");
      const from = resolve(base);
      const to = resolve(head);
      if (from === undefined || to === undefined)
        return httpError(404, "Not Found");
      const wanted = ancestors(from);
      const reached = ancestors(to);
      const behind = [...wanted].filter((sha) => !reached.has(sha)).length;
      const ahead = [...reached].filter((sha) => !wanted.has(sha)).length;
      return {
        status: behind === 0 ? (ahead === 0 ? "identical" : "ahead") : "behind",
        ahead_by: ahead,
        behind_by: behind,
        total_commits: ahead,
      };
    },
    [`repos/${repository}/pulls`]: (
      args: string[],
      { input }: { input?: string },
    ) => {
      if (refuse(args)) return httpError(403, "Resource not accessible");
      if (args.includes("POST")) {
        const pull = {
          number: 10 + pulls.length,
          head: String(body(input).head ?? ""),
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
  return { files, pulls, refs, commits, trees, handlers };
}
