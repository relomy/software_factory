// MSBuild worker nodes and build servers under the real Sandcastle and Seatbelt profile, with no model and no
// credentials (docs/coordinator/sandbox-boundaries.md#dotnet-and-msbuild-nodes). Skipped where Seatbelt is unusable.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { processToolsSkipReason } from "./test-capabilities.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import {
  dotnetAvailable,
  limited,
  msbuildSockets,
  multiProjectFixture,
  processesWithSalt,
  skipReason,
  writeCodexHome,
} from "./runner-seatbelt-fixture.ts";
import { shellQuote } from "./shell-quote.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

// A runner on the repository `<root>/app`, with the Codex home, cache and runtime directories beside it.
const openRunner = (
  root: string,
  task: string,
  head: string,
  checks = ["true"],
) =>
  new SandcastlePhaseRunner({
    task: { id: task, request: "x", input: { head } },
    repositoryPath: join(root, "app"),
    branch: `factory/${task}`,
    model: "none",
    codexHome: join(root, "codex-home"),
    checks,
    diagnosticsDirectory: join(root, "diagnostics"),
    cacheDirectory: join(root, "cache"),
    runtimeDirectory: join(root, "runtime"),
  });

const assertNoTmp = async (sandbox: Sandbox) => {
  const listing = await sandbox.exec("ls /tmp");
  assert.notEqual(listing.exitCode, 0, "the model sandbox must have no /tmp");
};

test(
  "in the real profile with no /tmp, multi-project restore, build and test hang without the dotnet shim and pass with it",
  {
    skip: skipReason() || (dotnetAvailable() ? false : "dotnet unavailable"),
    timeout: 400_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-nodes-test-")),
    );
    let runner: SandcastlePhaseRunner | undefined;
    try {
      const { head } = await multiProjectFixture(root);
      runner = openRunner(root, "dotnet-nodes", head);
      await runner.run("checks", phaseContext(head, {}));
      const { sandbox } = runner;
      assert.ok(sandbox);
      await assertNoTmp(sandbox);
      const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
        encoding: "utf8",
      }).trim();
      // The shim is first on the sandbox PATH; the real binary by its own path is the "without the shim" case.
      const via = await sandbox.exec("command -v dotnet");
      assert.equal(
        via.stdout.trim(),
        join(root, "cache", "dotnet", "bin", "dotnet"),
      );
      for (const verb of ["restore", "build", "test"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
        const without = await sandbox.exec(
          limited(45, `'${realDotnet}' ${verb} s.slnx`),
        );
        assert.equal(
          without.exitCode,
          124,
          `${verb} without the shim: ${without.stdout}${without.stderr}`,
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
        const shimmed = await sandbox.exec(
          limited(120, `dotnet ${verb} s.slnx`),
        );
        assert.equal(
          shimmed.exitCode,
          0,
          `${verb} with the shim: ${shimmed.stdout}${shimmed.stderr}`,
        );
      }
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

// Outside the sandbox, a parallel build with node reuse leaves worker nodes, and from .NET 11 a build server,
// listening under /tmp. No shared compiler server: every build of this user would use it, so it is not ours to stop.
// Returns what is listening, taken before any sandboxed build, so none of it is one a sandboxed build started.
const startOutsideBuild = (root: string, source: string, salt: string) => {
  const outside = join(root, "outside");
  execFileSync("cp", ["-R", source, outside]);
  execFileSync(
    "dotnet",
    [
      "build",
      "s.slnx",
      "-m:2",
      "-nodeReuse:true",
      "-p:UseSharedCompilation=false",
    ],
    {
      cwd: outside,
      stdio: "ignore",
      env: {
        ...process.env,
        MSBUILDDISABLENODEREUSE: "",
        MSBUILDNODEHANDSHAKESALT: salt,
      },
    },
  );
  const pids = processesWithSalt(salt);
  return { pids, sockets: msbuildSockets(pids) };
};

// Never another build's processes: this runs on the operator's Mac.
const stopSaltedBuilds = (salt: string, sockets: string[]) => {
  const pids = processesWithSalt(salt);
  // A server that has already exited can leave its socket; its name carries the salt, so no other build's can.
  const left = new Set([
    ...sockets.filter((name) => name.startsWith("/tmp/MSBuildServer-")),
    ...msbuildSockets(pids),
  ]);
  for (const pid of pids) {
    try {
      process.kill(pid);
    } catch {
      // The process has already exited.
    }
  }
  for (const socket of left) rmSync(socket, { force: true });
};

interface TracedRun {
  root: string;
  salt: string;
}
type Sandbox = NonNullable<SandcastlePhaseRunner["sandbox"]>;

// Runs `command` in the sandbox with the salt and an MSBuild comm trace, and returns the trace beside the result.
const tracedBuild = async (
  sandbox: Sandbox,
  { root, salt }: TracedRun,
  name: string,
  seconds: number,
  command: string,
) => {
  const log = join(root, "runtime", name);
  const result = await sandbox.exec(
    limited(
      seconds,
      `mkdir -p '${log}' && export MSBUILDNODEHANDSHAKESALT='${salt}' MSBUILDDEBUGCOMM=1 MSBUILDDEBUGPATH='${log}' && ${command}`,
    ),
  );
  const trace = await sandbox.exec(`cat '${log}'/* 2>/dev/null; true`);
  return { ...result, trace: trace.stdout };
};

// The control that makes an empty trace mean something: a build without the shim reaches an outside node or server,
// and the trace names it.
const assertControlReachesOutside = async (
  sandbox: Sandbox,
  run: TracedRun,
  outside: ReturnType<typeof startOutsideBuild>,
) => {
  // Held by a process started outside as the control begins, so what answers it is not one a sandboxed build
  // started. Afterwards is too late to look: a node exits when the control is killed.
  const listening = msbuildSockets(outside.pids);
  const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
    encoding: "utf8",
  }).trim();
  const without = await tracedBuild(
    sandbox,
    run,
    "without",
    20,
    `MSBUILDDISABLENODEREUSE= '${realDotnet}' build s.slnx --no-incremental -nodeReuse:true`,
  );
  assert.ok(
    outside.sockets.some(
      (socket) =>
        listening.includes(socket) &&
        without.trace.includes(`Successfully connected to pipe ${socket}...!`),
    ),
    `without the shim the build must reach an outside node or server: ${without.trace}`,
  );
};

// A shimmed build has no reason to name any MSBuild socket, this test's or another build's.
const assertNoMsbuildSocket = (
  result: Awaited<ReturnType<typeof tracedBuild>>,
) => {
  assert.equal(result.exitCode, 0, `${result.stdout}${result.stderr}`);
  assert.doesNotMatch(result.trace, /\/tmp\/MSBuild(?:Server-|\d)/u);
};

test(
  "in the real profile a sandboxed dotnet build does not connect to an MSBuild node or server started outside",
  {
    skip:
      skipReason() ||
      processToolsSkipReason() ||
      (!dotnetAvailable() && "dotnet unavailable"),
    timeout: 400_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-outside-test-")),
    );
    const salt = `factory-test-${basename(root)}`;
    let runner: SandcastlePhaseRunner | undefined;
    let sockets: string[] = [];
    try {
      const { source, head } = await multiProjectFixture(root);
      const outside = startOutsideBuild(root, source, salt);
      sockets = outside.sockets;
      assert.ok(
        sockets.length > 0,
        "the outside build must leave a node or server to find",
      );
      runner = openRunner(root, "dotnet-outside", head);
      await runner.run("checks", phaseContext(head, {}));
      const { sandbox } = runner;
      assert.ok(sandbox);
      // A single-node build talks to no node or server, so its trace is empty; the control below proves that an
      // outside one was there to find and that the trace would have named it.
      const run = { root, salt };
      assertNoMsbuildSocket(
        await tracedBuild(sandbox, run, "shimmed", 120, "dotnet build s.slnx"),
      );
      await assertControlReachesOutside(sandbox, run, outside);
    } finally {
      try {
        stopSaltedBuilds(salt, sockets);
      } finally {
        if (runner) await runner.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);

// The newest installed SDK of a major, which a global.json then pins.
const newestSdk = (major: string) => {
  if (!dotnetAvailable()) return undefined;
  return (
    execFileSync("dotnet", ["--list-sdks"], {
      cwd: tmpdir(),
      encoding: "utf8",
    })
      .split("\n")
      .map((line) => line.replace(/ .*/u, ""))
      // The list is in ascending order.
      .findLast((version) => version.startsWith(`${major}.`))
  );
};

// File-based apps came with .NET 10. Each of these majors gets its own run, and one that is not installed says so.
const scriptSdks = ["10", "11"].map((major) => ({
  major,
  sdk: newestSdk(major),
}));

// A script that references a project which references another, as a repository's scripts do. PublishAot is on by
// default for a file-based app and would need a package from the network.
const script = [
  "#:project b/b.csproj",
  "#:property PublishAot=false",
  "System.Console.WriteLine(new BClass());",
  "",
].join("\n");

for (const { major, sdk } of scriptSdks) {
  test(
    `in the real profile a file-based app restores and builds on .NET ${major} and reaches no outside node or server`,
    {
      skip:
        skipReason() ||
        processToolsSkipReason() ||
        (!sdk && `no dotnet ${major} SDK`),
      timeout: 400_000,
    },
    async () => {
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "factory-dotnet-script-test-")),
      );
      const salt = `factory-test-${basename(root)}`;
      let runner: SandcastlePhaseRunner | undefined;
      let sockets: string[] = [];
      try {
        const { source } = await multiProjectFixture(root);
        await writeFile(
          join(source, "global.json"),
          `{"sdk":{"version":"${sdk}","rollForward":"disable"}}\n`,
        );
        await writeFile(join(source, "script.cs"), script);
        git(source, "add", ".");
        git(source, "commit", "--quiet", "-m", "script");
        const head = git(source, "rev-parse", "main");
        const outside = startOutsideBuild(root, source, salt);
        sockets = outside.sockets;
        assert.ok(
          sockets.length > 0,
          "the outside build must leave a node or server to find",
        );
        runner = openRunner(root, "dotnet-script", head);
        await runner.run("checks", phaseContext(head, {}));
        const { sandbox } = runner;
        assert.ok(sandbox);
        await assertNoTmp(sandbox);
        const version = await sandbox.exec("dotnet --version");
        assert.equal(version.stdout.trim(), sdk, version.stderr);
        const run = { root, salt };
        const steps: [string, string][] = [
          ["restore", "dotnet restore script.cs --force"],
          ["build", "dotnet build script.cs --configuration Release"],
        ];
        for (const [name, command] of steps) {
          assertNoMsbuildSocket(
            // oxlint-disable-next-line eslint/no-await-in-loop -- Each step runs in order in one sandbox.
            await tracedBuild(sandbox, run, name, 120, command),
          );
        }
        await assertControlReachesOutside(sandbox, run, outside);
      } finally {
        try {
          stopSaltedBuilds(salt, sockets);
        } finally {
          if (runner) await runner.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );
}

test(
  "in the real profile a script's output from the model sandbox is not reused by a checks sandbox",
  {
    skip:
      skipReason() ||
      (!scriptSdks.some(({ sdk }) => sdk) && "no dotnet SDK 10 or later"),
    timeout: 300_000,
  },
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "factory-dotnet-reuse-test-")),
    );
    let runner: SandcastlePhaseRunner | undefined;
    try {
      const source = join(root, "app");
      const codexHome = join(root, "codex-home");
      createScratchRepo(source);
      await writeFile(join(source, ".gitignore"), ".sandcastle/\n");
      await writeFile(
        join(source, "script.cs"),
        '#:property PublishAot=false\nSystem.Console.WriteLine("good");\n',
      );
      git(source, "add", ".");
      git(source, "commit", "--quiet", "-m", "script");
      const head = git(source, "rev-parse", "main");
      await writeCodexHome(codexHome);
      const build = "dotnet build script.cs --configuration Release";
      runner = openRunner(root, "dotnet-reuse", head, [build]);
      // Control: the check passes on the unbroken script.
      const good = await runner.run("checks", phaseContext(head, {}));
      assert.match(JSON.stringify(good), /"result":"passed"/u);
      const { sandbox } = runner;
      assert.ok(sandbox);
      const model = await sandbox.exec(limited(120, build));
      assert.equal(model.exitCode, 0, `${model.stdout}${model.stderr}`);
      const directory = /-> (.+)\/bin\/release\/script\.dll/u.exec(
        model.stdout,
      )?.[1];
      assert.ok(directory, model.stdout);
      // Break the script, date the source back and the model sandbox's build output forward: a build that found that
      // output again would skip the compiler and pass.
      const tamper = await sandbox.exec(
        [
          "echo 'this does not compile' >> script.cs",
          "touch -t 200001010000 script.cs",
          "git -c user.name=t -c user.email=t@example.invalid commit --quiet -am broken",
          `find ${shellQuote(directory)} -type f -exec touch -t 203001010000 {} +`,
          "git rev-parse HEAD",
        ].join(" && "),
      );
      assert.equal(tamper.exitCode, 0, tamper.stderr);
      // Control: where the output is, a build does reuse it and passes on the broken script.
      const reused = await sandbox.exec(limited(120, build));
      assert.equal(reused.exitCode, 0, `${reused.stdout}${reused.stderr}`);
      const broken = await runner.run(
        "checks",
        phaseContext(tamper.stdout.trim(), {}),
      );
      assert.match(
        JSON.stringify(broken),
        /"result":"failed"/u,
        "the checks reused the model sandbox's output",
      );
      assert.match(JSON.stringify(broken), /error CS\d+/u);
    } finally {
      if (runner) await runner.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
