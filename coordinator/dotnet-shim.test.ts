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
  const userHomeRecord = join(root, "user-home.txt");
  writeFileSync(
    join(realDirectory, "dotnet"),
    `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${JSON.stringify(record)}\nprintf '%s' "\${CFFIXED_USER_HOME-unset}" > ${JSON.stringify(userHomeRecord)}\nexit "\${FAKE_EXIT:-0}"\n`,
  );
  chmodSync(join(realDirectory, "dotnet"), 0o755);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync("dotnet", args, {
      cwd: root,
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
    // The CFFIXED_USER_HOME the real dotnet saw, or "unset".
    const userHome = seen && readFileSync(userHomeRecord, "utf8");
    return { result, seen, userHome };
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

// The scripts and look-alikes the file-based app tests name, relative to the fixture's working directory.
function writeScripts(root: string) {
  for (const name of ["a.cs", "with space.cs", "B.CS"])
    writeFileSync(join(root, name), "");
  mkdirSync(join(root, "directory.cs"));
}

// `-m:1` or `-nodeReuse:false` makes dotnet hand the script to MSBuild as a project file (MSB4025).
test("a file-based app is run without -m:1 and -nodeReuse:false", () =>
  withFixture(({ root, run }) => {
    writeScripts(root);
    for (const command of ["restore", "build", "publish", "pack", "clean"]) {
      assert.deepEqual(run([command, "a.cs"]).seen, [
        command,
        "-p:UseSharedCompilation=false",
        "a.cs",
      ]);
    }
    for (const args of [
      ["a.cs", "--force"],
      ["a.cs", "--configuration", "Release"],
      ["--configuration", "Release", "a.cs"],
      ["-c:Release", "a.cs"],
      ["--property:A=1", "a.cs"],
      ["--no-restore", "a.cs"],
      ["--nologo", "a.cs"],
      ["with space.cs"],
      ["B.CS"],
      [join(root, "a.cs")],
      // Flags that take no value, or an optional one.
      ["--no-logo", "a.cs"],
      ["/nologo", "a.cs"],
      ["-bl", "a.cs"],
      ["--sc", "a.cs"],
      ["--self-contained", "a.cs"],
      ["--self-contained", "false", "a.cs"],
      ["--tl", "off", "a.cs"],
    ]) {
      assert.deepEqual(
        run(["build", ...args]).seen,
        ["build", "-p:UseSharedCompilation=false", ...args],
        args.join(" "),
      );
    }
    // `-f` is --force to restore and -s is --serviceable to pack; elsewhere both take a value.
    for (const [command, flag] of [
      ["restore", "-f"],
      ["pack", "-s"],
    ] as const) {
      assert.deepEqual(run([command, flag, "a.cs"]).seen, [
        command,
        "-p:UseSharedCompilation=false",
        flag,
        "a.cs",
      ]);
    }
    assert.deepEqual(
      run(["build", "-p:UseSharedCompilation=true", "a.cs"]).seen,
      ["build", "-p:UseSharedCompilation=true", "a.cs"],
    );
  }));

test("a .cs string that is not a file-based app keeps every single-node flag", () =>
  withFixture(({ root, run }) => {
    writeScripts(root);
    const cases: [string, ...string[]][] = [
      // Only restore, build, publish, pack and clean take a file-based app.
      ["test", "a.cs"],
      ["msbuild", "a.cs"],
      // An option's value.
      ["build", "--configfile", "a.cs"],
      ["build", "-o", "a.cs", "s.sln"],
      ["publish", "--output", "a.cs"],
      ["build", "/p", "a.cs"],
      // Attached to its option.
      ["build", "-p:Extra=a.cs"],
      ["build", "--artifacts-path=a.cs"],
      // Not an existing file.
      ["build", "missing.cs"],
      ["build", "directory.cs"],
      ["build", "-f", "a.cs"],
      ["restore", "-s", "a.cs"],
      // dotnet takes a file-based app only as its one argument.
      ["build", "s.sln", "a.cs"],
      ["build", "a.cs", "s.sln"],
      ["build", "@x.rsp", "a.cs"],
      ["restore", "s.sln", "--source", "feed", "a.cs"],
    ];
    for (const [command, ...rest] of cases) {
      assert.deepEqual(
        run([command, ...rest]).seen,
        [command, ...SINGLE_NODE, ...rest],
        [command, ...rest].join(" "),
      );
    }
    // After `--` it belongs to the program.
    assert.deepEqual(run(["build", "s.sln", "--", "a.cs"]).seen, [
      "build",
      ...SINGLE_NODE,
      "s.sln",
      "--",
      "a.cs",
    ]);
  }));

// Without it .NET has nowhere to put a script's build output: the sandbox denies the real user home, which is where
// macOS looks whatever HOME says. The sandbox's HOME is its own, so no other sandbox reuses that output.
test("a file-based app and `dotnet test`, and nothing else, get the sandbox HOME as the macOS user home", () =>
  withFixture(({ root, run }) => {
    writeScripts(root);
    const home = join(root, "home");
    mkdirSync(home);
    for (const args of [
      ["restore", "s.sln"],
      ["build", "s.sln"],
      ["publish", "s.sln"],
      ["pack", "s.sln"],
      ["clean", "s.sln"],
      ["msbuild", "a.cs"],
      ["run", "a.cs"],
      ["build", "-o", "a.cs"],
      ["--info"],
    ]) {
      assert.equal(run(args, { HOME: home }).userHome, "unset", args.join(" "));
    }
    assert.ok(!existsSync(join(home, "Library")));
    for (const command of ["restore", "build", "publish", "pack", "clean"]) {
      const { result, userHome } = run([command, "a.cs"], { HOME: home });
      assert.equal(userHome, home, command);
      assert.equal(result.stderr, "", command);
    }
    assert.ok(
      statSync(join(home, "Library", "Application Support")).isDirectory(),
    );
  }));

// A test may start `dotnet build x.cs` itself. .NET finds that nested dotnet beside the running one, before PATH, so
// the shim never sees it: it has to inherit the variable from `dotnet test`.
test("`dotnet test` passes the sandbox HOME on to what it starts, with its arguments as before", () =>
  withFixture(({ root, run }) => {
    const home = join(root, "home");
    mkdirSync(home);
    const { result, seen, userHome } = run(["test", "s.sln", "--no-build"], {
      HOME: home,
    });
    assert.equal(userHome, home);
    assert.equal(result.stderr, "");
    assert.deepEqual(seen, ["test", ...SINGLE_NODE, "s.sln", "--no-build"]);
    assert.ok(
      statSync(join(home, "Library", "Application Support")).isDirectory(),
    );
  }));

test("a CFFIXED_USER_HOME the caller set is kept", () =>
  withFixture(({ root, run }) => {
    writeScripts(root);
    const home = join(root, "home");
    for (const args of [
      ["build", "a.cs"],
      ["test", "s.sln"],
    ]) {
      const { userHome } = run(args, {
        HOME: home,
        CFFIXED_USER_HOME: "/caller/home",
      });
      assert.equal(userHome, "/caller/home", args.join(" "));
    }
    assert.ok(!existsSync(home));
  }));

test("when the user home cannot be created the shim says so and names no other place", () =>
  withFixture(({ root, run }) => {
    writeScripts(root);
    const file = join(root, "not-a-directory");
    writeFileSync(file, "");
    const environments: Record<string, string>[] = [{ HOME: file }, {}];
    const commands: [args: string[], seen: string[]][] = [
      [
        ["build", "a.cs"],
        ["build", "-p:UseSharedCompilation=false", "a.cs"],
      ],
      [
        ["test", "s.sln"],
        ["test", ...SINGLE_NODE, "s.sln"],
      ],
    ];
    for (const env of environments) {
      for (const [args, expected] of commands) {
        const { result, seen, userHome } = run(args, env);
        assert.match(
          result.stderr,
          /dotnet shim: cannot create .*file-based app.*dotnet test/u,
        );
        assert.equal(userHome, "unset");
        // dotnet still runs, to fail with its own error.
        assert.deepEqual(seen, expected);
      }
    }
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
