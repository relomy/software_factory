// The git the unit tests run.
import { existsSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { resolveCommandLineToolsGit } from "../../coordinator/host-git-tool.ts";

// On macOS /usr/bin/git is an xcode-select shim that costs about 3.4 ms of CPU
// per spawn against 1.7 ms for the real binary, and git is 92% of the suite's
// spawns. Run the real one directly: a symlink first on PATH. Git finds its
// helpers, templates and system config relative to the path it was started by,
// not the link's target, so the link sits in bin/ beside links to the tree's
// libexec/ and share/. Without them Apple git falls back to
// /Applications/Xcode.app, which the Seatbelt sandbox cannot read on a host
// with Xcode (the sandbox takes PATH from here but not the two variables below).
// Production's sandboxed paths resolve the same binary through
// resolveCommandLineToolsGit. Off darwin this changes nothing. On darwin a git
// that cannot be resolved or lacks either directory throws before any test
// starts, so a run never has a half-set environment or silently keeps the shim.
export function directGitEnv(
  root: string,
  {
    platform = process.platform,
    path = process.env.PATH,
    resolveGit = resolveCommandLineToolsGit,
  }: {
    platform?: NodeJS.Platform;
    path?: string;
    resolveGit?: () => string;
  } = {},
) {
  if (platform !== "darwin") return {};
  const gitPath = resolveGit();
  const usr = dirname(dirname(realpathSync(gitPath)));
  const gitExecPath = join(usr, "libexec", "git-core");
  const gitTemplateDir = join(usr, "share", "git-core", "templates");
  for (const [name, dir] of [
    ["GIT_EXEC_PATH", gitExecPath],
    ["GIT_TEMPLATE_DIR", gitTemplateDir],
  ] as const) {
    if (!existsSync(dir)) {
      throw new Error(
        `Cannot run unit tests with git ${gitPath} directly: ${name} ${dir} does not exist`,
      );
    }
  }
  const linkedUsr = join(root, "git-usr");
  const binDir = join(linkedUsr, "bin");
  mkdirSync(binDir, { recursive: true });
  symlinkSync(gitPath, join(binDir, "git"));
  for (const name of ["libexec", "share"]) {
    symlinkSync(join(usr, name), join(linkedUsr, name));
  }
  return {
    PATH: [binDir, path].filter(Boolean).join(delimiter),
    GIT_EXEC_PATH: gitExecPath,
    GIT_TEMPLATE_DIR: gitTemplateDir,
  };
}

// The git the tests run, resolved once per run: the Command Line Tools git on
// darwin (see directGitEnv), plain `git` elsewhere. A failure is kept, not
// thrown: directGitEnv throws it when a test needs the git.
export function resolveTestGit() {
  if (process.platform !== "darwin") return { git: "git" };
  try {
    return { git: resolveCommandLineToolsGit() };
  } catch (error) {
    return { error };
  }
}
