// Shared fixtures for Explore activity tests: a temporary Git repository, a canonical state directory derived from a
// fixture home, an injected Explore GitHub seam that also carries a fake label tracker, and a scripted phase runner.
// Not a test file; it holds no assertions.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "./cli.mjs";
import { gitChildEnv } from "./git-env.mjs";
import { fakeTracker } from "./activity-fixtures.mjs";
import { report } from "./fixtures/explore.mjs";

export const LABEL = "agent:in-progress";
export const EXPLORE_SOURCE = { repo: "owner/project", issue: 9 };

const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

// The canonical directory is derived from the home directory, so the fixture points HOME at a temporary root.
export async function withExploreFixture(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-expl-")));
  const home = process.env.HOME;
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/project.git"
    );
    await writeFile(join(source, "README.md"), "seed\n");
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    process.env.HOME = join(root, "home");
    const canonical = join(
      root,
      "home",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });
    await symlink(join(root, "home"), join(root, "home-link"));
    const alias = join(
      root,
      "home-link",
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    const alternate = join(root, "alternate");
    await mkdir(alternate);

    const fixture = {
      root,
      source,
      codexHome,
      canonical,
      alias,
      alternate,
      head: git(source, "rev-parse", "HEAD"),
      git,
      // Builds the injected seams. `tracker` is the fake label tracker; `published` collects report comments.
      // `reportsReadiness` makes the scripted runner announce readiness itself (as the production runner does);
      // `githubOverrides` replace issue-side calls; `runnerFailure` makes runner creation fail.
      seams({
        tracker = fakeTracker(),
        createComment,
        run,
        close,
        reportsReadiness = false,
        githubOverrides = {},
        runnerFailure,
      } = {}) {
        const published = [];
        const comments = [];
        const github = {
          identity: { mode: "gh-fallback", login: "operator" },
          readIssueLabels: (request) => tracker.readIssueLabels(request),
          addIssueLabel: (request) => tracker.addIssueLabel(request),
          removeIssueLabel: (request) => tracker.removeIssueLabel(request),
          async getIssue() {
            return {
              number: 9,
              title: "Parser",
              body: "Question",
              comments: 0,
            };
          },
          async listComments() {
            return structuredClone(comments);
          },
          async createComment(issue, commentBody) {
            if (createComment) await createComment(issue, commentBody);
            published.push(commentBody);
            const comment = { id: 100 + published.length, body: commentBody };
            comments.push(comment);
            return structuredClone(comment);
          },
          ...githubOverrides,
        };
        const phaseRunners = [];
        return {
          tracker,
          github,
          published,
          phaseRunners,
          dependencies: {
            createExploreGithub: async () => github,
            createPhaseRunner: async () => {
              if (runnerFailure) throw runnerFailure;
              phaseRunners.push(true);
              return {
                ...(reportsReadiness ? { reportsReadiness: true } : {}),
                run: (phase, context) =>
                  (run ?? (async () => report))(phase, context),
                ...(close ? { close } : {}),
              };
            },
          },
        };
      },
      args(extra = []) {
        return [
          "explore",
          "--repo",
          source,
          "--issue",
          "9",
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          codexHome,
          ...extra,
        ];
      },
      // Runs `call` (default: the production CLI), capturing console output.
      async run(args, dependencies, { rejects = false, call = main } = {}) {
        const lines = { out: [], err: [] };
        const { log, error } = console;
        console.log = (...parts) => lines.out.push(parts.join(" "));
        console.error = (...parts) => lines.err.push(parts.join(" "));
        try {
          lines.code = await call(args, dependencies);
        } catch (thrown) {
          if (!rejects) throw thrown;
          lines.thrown = thrown;
        } finally {
          console.log = log;
          console.error = error;
        }
        return lines;
      },
      // The one Explore record of a directory (default: canonical).
      async savedExplore(directory = canonical) {
        const names = (await readdir(directory)).filter((name) =>
          /^explore-.*\.json$/u.test(name)
        );
        if (names.length !== 1)
          throw new Error(`expected one Explore record, found ${names.length}`);
        return JSON.parse(await readFile(join(directory, names[0]), "utf8"));
      },
      async savedExploreOrNull(directory = canonical) {
        try {
          return await this.savedExplore(directory);
        } catch {
          return null;
        }
      },
    };
    await body(fixture);
  } finally {
    process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  }
}
