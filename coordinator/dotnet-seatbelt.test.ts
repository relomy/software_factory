// MSBuild worker nodes and build servers under the real Sandcastle and Seatbelt profile, with no model and no
// credentials (docs/coordinator/sandbox-boundaries.md#dotnet-and-msbuild-nodes). Skipped where Seatbelt is unusable.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import { processToolsSkipReason } from "./test-capabilities.ts";
import { SandcastlePhaseRunner } from "./sandcastle-runner.ts";
import { phaseContext } from "./sandcastle-runner-fakes.ts";
import {
  assertControlReachesOutside,
  assertNoMsbuildSocket,
  assertNoTmp,
  dotnetAvailable,
  limited,
  multiProjectFixture,
  openRunner,
  scriptSdks,
  skipReason,
  startOutsideBuild,
  stopSaltedBuilds,
  tracedBuild,
  writeCodexHome,
} from "./runner-seatbelt-fixture.ts";
import { shellQuote } from "./shell-quote.ts";
import {
  createScratchRepo,
  git,
} from "../scripts/test-support/scratch-git-repo.ts";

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
