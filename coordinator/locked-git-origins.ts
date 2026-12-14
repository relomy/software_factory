export const githubSlugPattern = "[a-z0-9_-]+/[a-z0-9_.-]+?";
export const lockedGitHubOrigin = new RegExp(
  `^(https://github\\.com/(${githubSlugPattern})(?:\\.git)?)(?:\\?[^#\\s]*)?#([a-f0-9]{40})$`,
  "i",
);

export async function writeSetupGitConfig(
  gitConfig: string,
  lockedUrls: Iterable<string>,
  prepared: ReadonlyMap<string, string>,
  git: (args: string[]) => Promise<string>,
) {
  const rewrites = new Map(prepared);
  const prefixes = [...prepared.keys()];
  for (const lockedUrl of lockedUrls) {
    const url = URL.parse(lockedUrl);
    if (url?.protocol !== "https:" || url.hostname !== "github.com") continue;
    url.search = "";
    url.hash = "";
    // uv also accepts a revision appended to the repository path.
    url.pathname = url.pathname.split("@", 1)[0] ?? "";
    const origin = url.href;
    // Git applies only the longest matching prefix, and does not rewrite twice.
    if (
      !prepared.has(origin) &&
      prefixes.some((prefix) => origin.startsWith(prefix))
    )
      rewrites.set(origin, origin);
  }
  for (const [origin, destination] of rewrites)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Git config updates share a file.
    await git([
      "config",
      "--file",
      gitConfig,
      "--add",
      `url.${destination}.insteadOf`,
      origin,
    ]);
}
