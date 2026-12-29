// Release acceptance gate for independent run storage (#143). Run through `npm run acceptance` (which first
// runs the formatting check and the full test suite) or directly:
//   node scripts/independent-acceptance.ts [--keep] [source-checkout]
// It publishes this checkout's committed HEAD from an independent run repository to a disposable bare remote
// through the real publication path, so a fixture pre-push hook in the approved tree runs in the publication
// checkout after the repository's setup. It never touches the checkout's configured remotes. Prints the
// evidence as JSON; exits non-zero with the failure when any guarantee is not met.
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gitChildEnv } from "../coordinator/git-env.ts";
import { hostGit } from "../coordinator/host-git.ts";
import { runIndependentAcceptance } from "../coordinator/independent-acceptance.ts";
import { createGitPublisher } from "../coordinator/publication.ts";
import { errorMessageText } from "../coordinator/error-output.ts";

const args = process.argv.slice(2);
const keep = args.includes("--keep");
const sourcePath = resolve(args.find((arg) => !arg.startsWith("--")) ?? ".");

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

// The setup commands `.factory.json` lists; a `setup` that is not a list of strings fails the gate instead of running.
function setupCommandsOf(config: unknown): string[] {
  const setup =
    typeof config === "object" && config !== null && "setup" in config
      ? config.setup
      : undefined;
  if (setup === undefined) return [];
  if (!isStrings(setup))
    throw new Error(".factory.json `setup` must be a list of strings");
  return setup;
}

const run = (cwd: string, command: string, ...rest: string[]) =>
  execFileSync(command, rest, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
const git = hostGit;

const root = await mkdtemp(join(tmpdir(), "factory-acceptance-"));
const remote = join(root, "remote.git");
let failed = false;
try {
  git(root, "init", "--quiet", "--bare", "-b", "main", remote);
  const setup = setupCommandsOf(
    JSON.parse(await readFile(join(sourcePath, ".factory.json"), "utf8")),
  );
  const evidence = await runIndependentAcceptance({
    sourcePath,
    directory: join(root, "runtime"),
    remote,
    git,
    createPublisher: createGitPublisher,
    setupCommands: setup,
    environment: {
      pnpm: run(sourcePath, "pnpm", "--version"),
      git: git(sourcePath, "--version"),
    },
  });
  console.log(JSON.stringify(evidence, null, 2));
} catch (error) {
  failed = true;
  console.error(
    `Independent run acceptance FAILED: ${errorMessageText(error)}`,
  );
} finally {
  if (keep) console.error(`Kept disposable remote and storage: ${root}`);
  else await rm(root, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
