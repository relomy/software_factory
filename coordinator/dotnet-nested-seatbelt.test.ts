// A `dotnet` that a test starts itself, under the real Sandcastle and Seatbelt profile. .NET looks for it beside the
// running dotnet before PATH, so it bypasses the factory's shim and only inherits the environment
// (docs/coordinator/sandbox-boundaries.md#a-dotnet-that-a-test-starts). Skipped where Seatbelt is unusable.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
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
  multiProjectFixture,
  openRunner,
  pinSdk,
  scriptSdks,
  skipReason,
  startOutsideBuild,
  stopSaltedBuilds,
  tracedBuild,
} from "./runner-seatbelt-fixture.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";

// A stand-in for a test project and its testhost that needs no package from the network: `dotnet test` builds it and
// runs it as `dotnet t.dll`, and it starts `dotnet build x.cs` the way a test does.
const testProject = `<Project>
  <Import Project="Sdk.props" Sdk="Microsoft.NET.Sdk" />
  <PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <Import Project="Sdk.targets" Sdk="Microsoft.NET.Sdk" />
  <Target Name="VSTest" DependsOnTargets="Build">
    <Exec Command="&quot;$(DOTNET_HOST_PATH)&quot; &quot;$(TargetPath)&quot;" />
  </Target>
</Project>
`;

const testProgram = `using System.Diagnostics;
using var process = Process.Start(new ProcessStartInfo("dotnet", ["build", "../scripts/x.cs", "--no-incremental"]))!;
process.WaitForExit();
return process.ExitCode;
`;

const addNestedBuild = async (source: string, sdk: string) => {
  await mkdir(join(source, "tests"));
  await mkdir(join(source, "scripts"));
  await pinSdk(source, sdk);
  await writeFile(join(source, "tests", "t.csproj"), testProject);
  await writeFile(join(source, "tests", "Program.cs"), testProgram);
  await writeFile(
    join(source, "scripts", "x.cs"),
    '#:property PublishAot=false\nSystem.Console.WriteLine("x");\n',
  );
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "nested build");
  return git(source, "rev-parse", "main");
};

// A compiler server outside the sandbox on a pipe of this test's own, `/tmp/<salt>`, so no other build of this user
// uses it. It inherits the salt, so `stopSaltedBuilds` stops it. Returns how often it has been asked to compile x.cs.
const startOutsideCompiler = (root: string, salt: string) => {
  const log = join(root, "outside-compiler.log");
  execFileSync(
    "dotnet",
    [
      "build",
      "a/a.csproj",
      "--no-incremental",
      "-nodeReuse:false",
      "-p:UseSharedCompilation=true",
    ],
    {
      cwd: join(root, "outside"),
      stdio: "ignore",
      env: {
        ...process.env,
        MSBUILDNODEHANDSHAKESALT: salt,
        SharedCompilationId: salt,
        RoslynCommandLineLogFile: log,
      },
    },
  );
  const requests = () =>
    readFileSync(log, "utf8").split("Received request x.cs").length - 1;
  assert.match(readFileSync(log, "utf8"), /Received request a\b/u);
  return requests;
};

for (const { major, sdk } of scriptSdks) {
  test(
    `in the real profile a script build that a test starts on .NET ${major} passes and reaches no outside server`,
    {
      skip:
        skipReason() ||
        processToolsSkipReason() ||
        (!sdk && `no dotnet ${major} SDK`),
      // Longer than the limits of the builds below together, so the cleanup gets to run.
      timeout: 600_000,
    },
    async () => {
      assert.ok(sdk);
      const root = await realpath(
        await mkdtemp(join(tmpdir(), "factory-dotnet-nested-test-")),
      );
      const salt = `factory-test-${basename(root)}`;
      let runner: SandcastlePhaseRunner | undefined;
      let sockets: string[] = [];
      try {
        const { source } = await multiProjectFixture(root);
        const head = await addNestedBuild(source, sdk);
        const outside = startOutsideBuild(root, source, salt);
        sockets = outside.sockets;
        assert.ok(
          sockets.length > 0,
          "the outside build must leave a node or server to find",
        );
        const compileRequests = startOutsideCompiler(root, salt);
        runner = openRunner(root, "dotnet-nested", head);
        await runner.run("checks", phaseContext(head, {}));
        const { sandbox } = runner;
        assert.ok(sandbox);
        await assertNoTmp(sandbox);
        const run = { root, salt };
        const command = `export SharedCompilationId='${salt}' && dotnet test tests/t.csproj`;
        // A script build asks for no MSBuild node or server even without MSBUILDDISABLENODEREUSE, so of the outside
        // servers only the compiler has a control of its own; the s.slnx control shows the trace would name the others.
        assertNoMsbuildSocket(
          await tracedBuild(sandbox, run, "nested", 180, command),
        );
        assert.equal(compileRequests(), 0, "no compile may leave the sandbox");

        // Control: the program really does bypass the shim. Run without `dotnet test`, nothing gives the nested build
        // a user home, though the shim is first on PATH.
        const bypassed = await tracedBuild(
          sandbox,
          run,
          "bypassed",
          120,
          "cd tests && dotnet bin/Debug/net10.0/t.dll",
        );
        assert.notEqual(bypassed.exitCode, 0);
        assert.match(
          `${bypassed.stdout}${bypassed.stderr}`,
          /Unable to determine a temporary directory path/u,
        );
        // Control: without the variable the nested build does reach the outside compiler server.
        const reached = await tracedBuild(
          sandbox,
          run,
          "reached",
          180,
          command.replace(
            "dotnet test",
            "env -u UseSharedCompilation dotnet test",
          ),
        );
        assert.equal(reached.exitCode, 0, `${reached.stdout}${reached.stderr}`);
        assert.ok(
          compileRequests() > 0,
          "the outside compiler server was reachable",
        );
        await assertControlReachesOutside(sandbox, run, outside);
      } finally {
        try {
          stopSaltedBuilds(salt, sockets);
          rmSync(`/tmp/${salt}`, { force: true });
        } finally {
          if (runner) await runner.close();
          await rm(root, { recursive: true, force: true });
        }
      }
    },
  );
}
