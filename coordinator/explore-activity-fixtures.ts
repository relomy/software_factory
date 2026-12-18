// Shared fixtures for Explore activity tests: a temporary Git repository, a canonical state directory derived from a
// fixture home, an injected Explore GitHub seam that also carries a fake label tracker, and a scripted phase runner.
// Not a test file; it holds no assertions.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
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
import { main } from "./cli.ts";
import { fakeTracker } from "./activity-fixtures.ts";
import { report } from "./fixtures/explore.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

type Dependencies = Parameters<typeof main>[1];
type Tracker = ReturnType<typeof fakeTracker>;
type LabelRequest = Parameters<Tracker["readIssueLabels"]>[0];

interface SeamOptions {
  tracker?: Tracker;
  createComment?: (issue: number, body: string) => unknown;
  run?: (phase: unknown, context: unknown) => unknown;
  close?: () => unknown;
  reportsReadiness?: boolean;
  githubOverrides?: Record<string, unknown>;
  runnerFailure?: Error;
}

interface Capture {
  out: string[];
  err: string[];
  code?: unknown;
  thrown?: unknown;
}

export const LABEL = "agent:in-progress";
export const EXPLORE_SOURCE = { repo: "owner/project", issue: 9 };

// The canonical directory is derived from the home directory, so the fixture points HOME at a temporary root.
export async function withExploreFixture(body: (fixture: unknown) => unknown) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-expl-")));
  const home = process.env.HOME;
  try {
    const source = createScratchRepo(join(root, "source"));
    git(
      source,
      "remote",
      "add",
      "origin",
      "https://github.com/owner/project.git",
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
      "coordinator",
    );
    await mkdir(canonical, { recursive: true });
    await symlink(join(root, "home"), join(root, "home-link"));
    const alias = join(
      root,
      "home-link",
      ".local",
      "share",
      "software-factory",
      "coordinator",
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
      }: SeamOptions = {}) {
        const published: string[] = [];
        const comments: unknown[] = [];
        const github = {
          identity: { mode: "gh-fallback", login: "operator" },
          readIssueLabels: (request: LabelRequest) =>
            tracker.readIssueLabels(request),
          addIssueLabel: (request: LabelRequest) =>
            tracker.addIssueLabel(request),
          removeIssueLabel: (request: LabelRequest) =>
            tracker.removeIssueLabel(request),
          async getIssue() {
            return {
              number: 9,
              title: "Parser",
              body: "Question",
              comments: 0,
              user: { login: "operator" },
              author_association: "OWNER",
            };
          },
          async listComments() {
            return structuredClone(comments);
          },
          async lockConversation() {
            return "locked";
          },
          async createComment(issue: number, commentBody: string) {
            if (createComment) await createComment(issue, commentBody);
            published.push(commentBody);
            const comment = {
              id: 100 + published.length,
              body: commentBody,
              user: { login: "operator" },
              author_association: "OWNER",
            };
            comments.push(comment);
            return structuredClone(comment);
          },
          ...githubOverrides,
        };
        const phaseRunners: boolean[] = [];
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
                run: (phase: unknown, context: unknown) =>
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
      async run(
        args: string[],
        dependencies: Dependencies,
        {
          rejects = false,
          call = main,
        }: { rejects?: boolean; call?: typeof main } = {},
      ) {
        const lines: Capture = { out: [], err: [] };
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
          /^explore-.*\.json$/u.test(name),
        );
        if (names.length !== 1)
          throw new Error(`expected one Explore record, found ${names.length}`);
        return JSON.parse(
          await readFile(join(directory, names[0] as string), "utf8"),
        ) as unknown;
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
