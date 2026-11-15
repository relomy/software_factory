// Shared fixture for the two-process activity tests: a source checkout, a fixture HOME whose canonical directory is
// the fixture's, a file-backed fake label tracker and a fake `gh`, and real coordinator child processes paused by
// file barriers. Not a test file; it holds no assertions.
import "./test-git-env.mjs";
import { execFileSync, spawn } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gitChildEnv } from "./git-env.mjs";

const child = new URL("./activity-process-child.mjs", import.meta.url).pathname;
export const LABEL = "agent:in-progress";
export const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: gitChildEnv(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export const exists = (path) =>
  access(path).then(
    () => true,
    () => false
  );

export async function waitForFile(path) {
  while (!(await exists(path)))
    await new Promise((resolve) => setTimeout(resolve, 10));
}

// A fake `gh` for the readiness commands: it serves one issue and its comments, records every call and creates
// comments from the stored list. Its state is files in the shared directory.
const FAKE_GH = (shared) => `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const shared = ${JSON.stringify(shared)};
const args = process.argv.slice(2);
fs.appendFileSync(path.join(shared, "gh.log"), args.join(" ") + "\\n");
const commentsPath = path.join(shared, "gh-comments.json");
const comments = () => JSON.parse(fs.existsSync(commentsPath) ? fs.readFileSync(commentsPath, "utf8") : "[]");
const [a, b] = args;
if (a === "issue" && b === "view") {
  process.stdout.write(JSON.stringify({ number: Number(args[2]), title: "Title", body: "Body", state: "OPEN", url: "https://example.test/issues/" + args[2], labels: [], comments: [] }));
} else if (a === "api") {
  process.stdout.write(JSON.stringify([comments()]));
} else if (a === "label" && b === "list") {
  process.stdout.write(JSON.stringify([{ name: "needs-human" }]));
} else if (a === "issue" && b === "comment") {
  const list = comments();
  list.push({ id: list.length + 1, body: args[args.indexOf("--body") + 1], created_at: new Date().toISOString(), html_url: "https://example.test/comment/" + (list.length + 1) });
  fs.writeFileSync(commentsPath, JSON.stringify(list));
} else if (a === "issue" && b === "edit") {
} else {
  process.stderr.write("unexpected gh call: " + args.join(" "));
  process.exit(1);
}
`;

export async function withFixture(body) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "factory-procs-")));
  try {
    const source = join(root, "source");
    git(root, "init", "-q", "-b", "main", source);
    git(source, "config", "user.email", "factory@example.invalid");
    git(source, "config", "user.name", "Factory Test");
    git(source, "remote", "add", "origin", "https://github.com/o/r.git");
    await writeFile(join(source, ".factory.json"), '{"checks":["true"]}');
    git(source, "add", ".");
    git(source, "commit", "-q", "-m", "seed");
    const codexHome = join(root, "codex-home");
    await mkdir(codexHome, { mode: 0o700 });
    await writeFile(join(codexHome, "auth.json"), "{}", { mode: 0o600 });
    const shared = join(root, "shared");
    await mkdir(shared);
    await writeFile(join(shared, "labels.json"), JSON.stringify(["bug"]));
    const home = join(root, "home");
    const canonical = join(
      home,
      ".local",
      "share",
      "software-factory",
      "coordinator"
    );
    await mkdir(canonical, { recursive: true });
    // An alias of the canonical directory through an ancestor symlink and a parent traversal.
    await symlink(home, join(root, "home-link"));
    const aliases = [
      join(
        root,
        "home-link",
        ".local",
        "share",
        "software-factory",
        "coordinator"
      ),
      join(canonical, "..", "coordinator"),
    ];
    const processes = [];
    // The fake gh serves the readiness commands; every child process finds it first on PATH.
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "gh"), FAKE_GH(shared), { mode: 0o755 });
    // A real coordinator process running the production CLI (or readiness command) with injected fixture seams.
    const launch = (name, args, { barriers = [], env = {} } = {}) => {
      const proc = spawn(process.execPath, [child, ...args], {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          HOME: home,
          ACTIVITY_SHARED: shared,
          ACTIVITY_NAME: name,
          ACTIVITY_BARRIERS: barriers.join(","),
          ...env,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk) => (stdout += chunk));
      proc.stderr.on("data", (chunk) => (stderr += chunk));
      const done = new Promise((resolve) =>
        proc.on("close", (code) => resolve({ code, stdout, stderr }))
      );
      processes.push(proc);
      return {
        done,
        // Ends the process where it stands, as a crash would: its lease and saved record stay behind.
        crash: () => proc.kill("SIGKILL"),
        reached: (point) =>
          waitForFile(join(shared, `${name}.${point}.reached`)),
        release: (point) =>
          writeFile(join(shared, `${name}.${point}.release`), ""),
      };
    };
    const start = (name, issue, { barriers = [], stateDir } = {}) =>
      launch(
        name,
        [
          "run",
          "--issue",
          String(issue),
          "--repo",
          source,
          "--runner",
          "sandcastle",
          "--model",
          "m",
          "--codex-home",
          codexHome,
          ...(stateDir ? ["--state-dir", stateDir] : []),
        ],
        { barriers }
      );
    try {
      await body({
        root,
        shared,
        canonical,
        aliases,
        source,
        codexHome,
        launch,
        start,
        labels: async () =>
          JSON.parse(await readFile(join(shared, "labels.json"), "utf8")),
        calls: async () =>
          (await readFile(join(shared, "calls.log"), "utf8").catch(() => ""))
            .split("\n")
            .filter(Boolean),
      });
    } finally {
      for (const proc of processes) proc.kill("SIGKILL");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
