import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { installDotnetShim } from "./dotnet-shim.ts";

const SINGLE_NODE = [
  "-m:1",
  "-nodeReuse:false",
  "-p:UseSharedCompilation=false",
];

// A scratch area with the shim installed and a fake `dotnet` that records its arguments, one per line.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "factory-dotnet-shim-"));
  const shimDirectory = installDotnetShim(join(root, "cache"));
  const realDirectory = join(root, "real");
  mkdirSync(realDirectory);
  const record = join(root, "args.txt");
  writeFileSync(
    join(realDirectory, "dotnet"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${JSON.stringify(record)}\nexit "\${FAKE_EXIT:-0}"\n`,
  );
  chmodSync(join(realDirectory, "dotnet"), 0o755);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync("dotnet", args, {
      encoding: "utf8",
      env: {
        PATH: `${shimDirectory}:${realDirectory}:/usr/bin:/bin`,
        ...env,
      },
    });
    let seen: string[] | undefined;
    try {
      seen = readFileSync(record, "utf8").split("\n").slice(0, -1);
      rmSync(record);
    } catch {
      seen = undefined;
    }
    return { result, seen };
  };
  return { root, shimDirectory, realDirectory, run };
}

// Runs `body` with a fixture and removes its scratch area after.
function withFixture(body: (scratch: ReturnType<typeof fixture>) => void) {
  const scratch = fixture();
  try {
    body(scratch);
  } finally {
    rmSync(scratch.root, { recursive: true, force: true });
  }
}

test("the shim adds the single-node flags after each MSBuild subcommand", () =>
  withFixture(({ run }) => {
    for (const command of [
      "restore",
      "build",
      "test",
      "publish",
      "pack",
      "clean",
      "msbuild",
    ]) {
      assert.deepEqual(run([command, "a.sln", "-c", "Release"]).seen, [
        command,
        ...SINGLE_NODE,
        "a.sln",
        "-c",
        "Release",
      ]);
    }
  }));

test("the flags go before the first --", () =>
  withFixture(({ run }) => {
    assert.deepEqual(
      run(["test", "--filter", "x", "--", "RunConfig.A=1"]).seen,
      ["test", ...SINGLE_NODE, "--filter", "x", "--", "RunConfig.A=1"],
    );
  }));

test("other commands and options pass unchanged", () =>
  withFixture(({ run }) => {
    for (const args of [
      ["run", "--project", "a"],
      ["run", "-m:1"],
      ["tool", "restore"],
      ["format"],
      ["nuget", "push"],
      ["new", "console"],
      ["--version"],
      ["--info"],
      ["app.dll", "build"],
      ["csharpier", "."],
      [],
    ]) {
      assert.deepEqual(run(args).seen, args, args.join(" "));
    }
  }));

test("a flag the caller passed is neither duplicated nor overridden", () =>
  withFixture(({ run }) => {
    const cases: [string[], string[]][] = [
      [["-m:4"], ["-nodeReuse:false", "-p:UseSharedCompilation=false"]],
      [["-m"], ["-nodeReuse:false", "-p:UseSharedCompilation=false"]],
      [
        ["--maxcpucount:2"],
        ["-nodeReuse:false", "-p:UseSharedCompilation=false"],
      ],
      [["/MAXCPUCOUNT"], ["-nodeReuse:false", "-p:UseSharedCompilation=false"]],
      [["-nr:true"], ["-m:1", "-p:UseSharedCompilation=false"]],
      [["-nodeReuse:true"], ["-m:1", "-p:UseSharedCompilation=false"]],
      [["/NODEREUSE:true"], ["-m:1", "-p:UseSharedCompilation=false"]],
      [["-p:UseSharedCompilation=true"], ["-m:1", "-nodeReuse:false"]],
      [["--property:usesharedcompilation=true"], ["-m:1", "-nodeReuse:false"]],
    ];
    for (const [given, added] of cases)
      assert.deepEqual(
        run(["build", ...given, "a.sln"]).seen,
        ["build", ...added, ...given, "a.sln"],
        given.join(" "),
      );
    // After `--` a lookalike belongs to the program, so it does not count as the caller's flag.
    assert.deepEqual(run(["test", "--", "-m:4"]).seen, [
      "test",
      ...SINGLE_NODE,
      "--",
      "-m:4",
    ]);
  }));

test("with VERIFY_SINGLE_NODE set, the single-node flags are still added", () =>
  withFixture(({ run }) => {
    for (const command of ["restore", "build", "test"]) {
      assert.deepEqual(
        run([command, "a.sln"], { VERIFY_SINGLE_NODE: "1" }).seen,
        [command, ...SINGLE_NODE, "a.sln"],
        command,
      );
    }
  }));

test("the shim execs the real binary: exit code and arguments with spaces survive", () =>
  withFixture(({ run }) => {
    const { result, seen } = run(["test", "a b.sln", "--filter", "X & Y"], {
      FAKE_EXIT: "7",
    });
    assert.equal(result.status, 7);
    assert.deepEqual(seen?.slice(-3), ["a b.sln", "--filter", "X & Y"]);
  }));

test("a signal that ends the real binary is not turned into an exit code", () =>
  withFixture(({ realDirectory, run }) => {
    writeFileSync(join(realDirectory, "dotnet"), "#!/bin/sh\nkill -TERM $$\n");
    assert.equal(run(["--version"]).result.signal, "SIGTERM");
  }));

test("the shim never runs itself: with no real dotnet it fails clearly", () =>
  withFixture(({ root, shimDirectory }) => {
    // The shim needs `dirname`, so a directory of its own holds only that, whatever the host has in /usr/bin.
    const tools = join(root, "tools");
    mkdirSync(tools);
    const dirname = ["/usr/bin", "/bin"]
      .map((directory) => join(directory, "dirname"))
      .find((candidate) => existsSync(candidate));
    assert.ok(dirname, "the host has a dirname");
    symlinkSync(dirname, join(tools, "dirname"));
    const result = spawnSync("dotnet", ["build"], {
      encoding: "utf8",
      env: { PATH: `${shimDirectory}:${tools}` },
      timeout: 10_000,
    });
    assert.equal(result.status, 127);
    assert.match(result.stderr, /no real dotnet/);
  }));

test("installing the shim is repeatable and leaves it executable", () => {
  const root = mkdtempSync(join(tmpdir(), "factory-dotnet-shim-"));
  try {
    const first = installDotnetShim(join(root, "cache"));
    const second = installDotnetShim(join(root, "cache"));
    assert.equal(first, second);
    assert.ok(statSync(join(first, "dotnet")).mode & 0o100);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
