// MSBuild worker nodes and build servers under the real Sandcastle and Seatbelt profile, with no model and no
// credentials (docs/coordinator/sandbox-boundaries.md#dotnet-and-msbuild-nodes). Skipped where Seatbelt is unusable.
import assert from "node:assert/strict";
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import { execFileSync } from "node:child_process";
import { rmSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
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
} from "./runner-seatbelt-fixture.ts";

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
      const { source, codexHome, head } = await multiProjectFixture(root);
      runner = new SandcastlePhaseRunner({
        task: { id: "dotnet-nodes", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/dotnet-nodes",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.run("checks", phaseContext(head, {}));
      const { sandbox } = runner;
      assert.ok(sandbox);
      const listing = await sandbox.exec("ls /tmp");
      assert.notEqual(
        listing.exitCode,
        0,
        "the model sandbox must have no /tmp",
      );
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
      (dotnetAvailable()
        ? (processToolsSkipReason() ?? false)
        : "dotnet unavailable"),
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
      const { source, codexHome, head } = await multiProjectFixture(root);
      // Outside the sandbox, a parallel build with node reuse leaves worker nodes, and from .NET 11 a build server,
      // listening under /tmp. No shared compiler server: every build of this user would use it, so it is not ours to stop.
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
      // Taken before any sandboxed build, so none of these is one a sandboxed build started.
      const outsidePids = processesWithSalt(salt);
      sockets = msbuildSockets(outsidePids);
      assert.ok(
        sockets.length > 0,
        "the outside build must leave a node or server to find",
      );
      runner = new SandcastlePhaseRunner({
        task: { id: "dotnet-outside", request: "x", input: { head } },
        repositoryPath: source,
        branch: "factory/dotnet-outside",
        model: "none",
        codexHome,
        checks: ["true"],
        diagnosticsDirectory: join(root, "diagnostics"),
        cacheDirectory: join(root, "cache"),
        runtimeDirectory: join(root, "runtime"),
      });
      await runner.run("checks", phaseContext(head, {}));
      const { sandbox } = runner;
      assert.ok(sandbox);
      const realDotnet = execFileSync("sh", ["-c", "command -v dotnet"], {
        encoding: "utf8",
      }).trim();
      const build = async (name: string, seconds: number, command: string) => {
        const log = join(root, "runtime", name);
        const result = await sandbox.exec(
          limited(
            seconds,
            `mkdir -p '${log}' && MSBUILDNODEHANDSHAKESALT='${salt}' MSBUILDDEBUGCOMM=1 MSBUILDDEBUGPATH='${log}' ${command}`,
          ),
        );
        const trace = await sandbox.exec(`cat '${log}'/* 2>/dev/null; true`);
        return { ...result, trace: trace.stdout };
      };
      // A single-node build talks to no node or server, so its trace is empty; the build without the shim below proves
      // that an outside one was there to find and that the trace would have named it.
      const shimmed = await build("shimmed", 120, "dotnet build s.slnx");
      assert.equal(shimmed.exitCode, 0, `${shimmed.stdout}${shimmed.stderr}`);
      // A shimmed build has no reason to name any MSBuild socket, this test's or another build's.
      assert.doesNotMatch(shimmed.trace, /\/tmp\/MSBuild(?:Server-|\d)/u);
      // Held by a process started outside as the control begins, so what answers it is not one a sandboxed build
      // started. Afterwards is too late to look: a node exits when the control is killed.
      const listening = msbuildSockets(outsidePids);
      const without = await build(
        "without",
        20,
        `MSBUILDDISABLENODEREUSE= '${realDotnet}' build s.slnx --no-incremental -nodeReuse:true`,
      );
      assert.ok(
        sockets.some(
          (socket) =>
            listening.includes(socket) &&
            without.trace.includes(
              `Successfully connected to pipe ${socket}...!`,
            ),
        ),
        `without the shim the build must reach an outside node or server: ${without.trace}`,
      );
    } finally {
      try {
        // Never another build's processes: this runs on the operator's Mac.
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
      } finally {
        if (runner) await runner.close();
        await rm(root, { recursive: true, force: true });
      }
    }
  },
);
