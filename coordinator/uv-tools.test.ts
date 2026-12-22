import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  gitShow,
  makeWritable,
  normalisePin,
  pathWithUv,
  satisfiesPin,
  selectUv,
  selectUvAtCommit,
  uvPinFrom,
  type UvCommand,
} from "./uv-tools.ts";

async function withRoot(body: (root: string) => Promise<void>) {
  const directory = await mkdtemp(join(tmpdir(), "factory-uv-tools-"));
  try {
    await body(join(directory, "uv-tools"));
  } finally {
    await makeWritable(directory);
    await rm(directory, { recursive: true, force: true });
  }
}

// Stands in for uv: the host's reports `host`; `uv pip install --target` leaves a uv of `release` in <target>/bin,
// or fails with `failure` after leaving half of one; a copy under a root reports the version in its `version` file.
function fakeUv({
  host = "0.14.0",
  release = "0.13.17",
  failure,
}: { host?: string; release?: string; failure?: string } = {}) {
  const calls: string[] = [];
  const run: UvCommand = async (file, args) => {
    calls.push([file, ...args].join(" "));
    if (args[0] === "--version") {
      if (file === "uv") return `uv ${host} (Homebrew 2026-12-17)\n`;
      return `uv ${(await readFile(join(file, "..", "..", "version"), "utf8")).trim()}\n`;
    }
    const target = args[args.indexOf("--target") + 1]!;
    await mkdir(join(target, "bin"), { recursive: true });
    await writeFile(join(target, "bin", "uv"), "");
    if (failure) throw new Error(failure);
    await writeFile(join(target, "version"), release);
    return "";
  };
  return { calls, run };
}

test("a pin is read from uv.toml, which wins over pyproject.toml, as in uv", () => {
  assert.equal(uvPinFrom({}), undefined);
  assert.equal(
    uvPinFrom({ "pyproject.toml": "[project]\nname='x'\n" }),
    undefined,
  );
  assert.equal(
    uvPinFrom({
      "pyproject.toml": '[tool.uv]\nrequired-version = ">=0.13.5,<0.14"\n',
    }),
    ">=0.13.5,<0.14",
  );
  assert.equal(
    uvPinFrom({
      "uv.toml": 'required-version = "==0.12.1"\n',
      "pyproject.toml": '[tool.uv]\nrequired-version = ">=0.13"\n',
    }),
    "==0.12.1",
  );
});

test("a version is matched against a PEP 440 specifier set", () => {
  assert.equal(satisfiesPin("0.14.0", ">=0.13.5,<0.14"), false);
  assert.equal(satisfiesPin("0.13.17", ">=0.13.5,<0.14"), true);
  assert.equal(satisfiesPin("0.13.4", ">=0.13.5,<0.14"), false);
  assert.equal(satisfiesPin("0.13.17", "==0.13.*"), true);
  assert.equal(satisfiesPin("0.14.0", "==0.13.*"), false);
  assert.equal(satisfiesPin("0.13.9", "~=0.13.5"), true);
  assert.equal(satisfiesPin("0.14.0", "~=0.13.5"), false);
  assert.equal(satisfiesPin("0.14", "<=0.14.0"), true);
  assert.equal(satisfiesPin("0.14.0", "!=0.14.0"), false);
  assert.throws(() => satisfiesPin("0.14.0", "nonsense"), /cannot read/);
});

test("a pin is read the way uv reads it: a bare version, a trailing comma, pre-release and dev versions", () => {
  assert.equal(satisfiesPin("0.14.0", "0.14.0"), true);
  assert.equal(satisfiesPin("0.14.0", "0.99.0"), false);
  assert.equal(satisfiesPin("0.14.0", ">=0.13.5,<0.15,"), true);
  assert.equal(satisfiesPin("0.14.0", ">=0.14.0rc1"), true);
  assert.equal(satisfiesPin("0.14.0", ">=0.14.0.dev1"), true);
  assert.equal(satisfiesPin("0.14.0", "<0.14.0rc1"), false);
  assert.equal(satisfiesPin("0.14.0rc1", "<0.14.0"), true);
  assert.equal(satisfiesPin("0.14.0", "<=0.14.0.post1"), true);
  assert.equal(satisfiesPin("0.14.0", ">= 0.13.5 , < 0.15"), true);
  assert.throws(() => satisfiesPin("0.14.0", ""), /cannot read/);
  assert.throws(() => satisfiesPin("0.14.0", ">=0.14.*"), /cannot read/);
  assert.equal(normalisePin("0.13.5"), "==0.13.5");
  assert.equal(normalisePin(">= 0.13.5 , <0.14,"), ">=0.13.5,<0.14");
  assert.equal(normalisePin("==0.13.*"), "==0.13.*");
});

test("a bare-version pin the host's uv does not satisfy is provisioned as an exact requirement", () =>
  withRoot(async (root) => {
    const uv = fakeUv({ release: "0.13.5" });
    const selected = await selectUv({ pin: "0.13.5", root, run: uv.run });
    assert.equal(selected.version, "0.13.5");
    assert.ok(uv.calls.some((call) => call.endsWith(" uv==0.13.5")));
  }));

test("a bare-version pin the host's uv satisfies keeps the host's uv", () =>
  withRoot(async (root) => {
    const uv = fakeUv();
    const selected = await selectUv({ pin: "0.14.0", root, run: uv.run });
    assert.deepEqual(selected, { version: "0.14.0", provisioned: false });
    assert.deepEqual(uv.calls, ["uv --version"]);
  }));

test("no pin or a pin the host's uv satisfies uses the host's uv and downloads nothing", () =>
  withRoot(async (root) => {
    for (const pin of [undefined, ">=0.13.5,<0.15"]) {
      const uv = fakeUv();
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each pin runs on its own fake uv.
      const selected = await selectUv({ pin, root, run: uv.run });
      assert.deepEqual(selected, { version: "0.14.0", provisioned: false });
      assert.deepEqual(uv.calls, ["uv --version"]);
    }
    assert.equal(existsSync(root), false);
  }));

test("an unmet pin provisions the newest matching uv read-only, and a second run reuses it", () =>
  withRoot(async (root) => {
    const uv = fakeUv();
    const first = await selectUv({ pin: ">=0.13.5,<0.14", root, run: uv.run });
    assert.equal(first.version, "0.13.17");
    assert.equal(first.binDirectory, join(root, "uv-0.13.17", "bin"));
    assert.ok(
      uv.calls.some(
        (call) =>
          call.startsWith(
            "uv pip install --no-config --only-binary :all: --target ",
          ) && call.endsWith("uv>=0.13.5,<0.14"),
      ),
    );
    assert.equal(
      (await stat(join(root, "uv-0.13.17", "bin", "uv"))).mode & 0o222,
      0,
    );
    assert.deepEqual((await readdir(root)).sort(), ["uv-0.13.17"]);

    const again = fakeUv();
    const second = await selectUv({
      pin: ">=0.13.5,<0.14",
      root,
      run: again.run,
    });
    assert.equal(second.binDirectory, first.binDirectory);
    assert.ok(!again.calls.some((call) => call.includes("pip install")));
  }));

test("a failed download leaves no copy a later run would use", () =>
  withRoot(async (root) => {
    const uv = fakeUv({ failure: "network unreachable" });
    await assert.rejects(
      selectUv({ pin: ">=0.13.5,<0.14", root, run: uv.run }),
      /network unreachable/,
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("a download the pin rejects is not kept", () =>
  withRoot(async (root) => {
    const uv = fakeUv({ release: "0.14.1" });
    await assert.rejects(
      selectUv({ pin: ">=0.13.5,<0.14", root, run: uv.run }),
      /rejects/,
    );
    assert.deepEqual(await readdir(root), []);
  }));

test("an interrupted download's staging directory is never reused", () =>
  withRoot(async (root) => {
    await mkdir(join(root, ".staging-abc", "bin"), { recursive: true });
    await writeFile(join(root, ".staging-abc", "bin", "uv"), "");
    await writeFile(join(root, ".staging-abc", "version"), "0.13.9");
    const uv = fakeUv();
    const selected = await selectUv({
      pin: ">=0.13.5,<0.14",
      root,
      run: uv.run,
    });
    assert.equal(selected.binDirectory, join(root, "uv-0.13.17", "bin"));
  }));

test("a copy already in the version's place that does not run is replaced by the verified download", () =>
  withRoot(async (root) => {
    // A `uv` with no `version` file stands in for a copy that is broken.
    await mkdir(join(root, "uv-0.13.17", "bin"), { recursive: true });
    await writeFile(join(root, "uv-0.13.17", "bin", "uv"), "");
    const uv = fakeUv();
    const selected = await selectUv({
      pin: ">=0.13.5,<0.14",
      root,
      run: uv.run,
    });
    assert.equal(selected.binDirectory, join(root, "uv-0.13.17", "bin"));
    assert.equal(
      await readFile(join(root, "uv-0.13.17", "version"), "utf8"),
      "0.13.17",
    );
    assert.deepEqual((await readdir(root)).sort(), ["uv-0.13.17"]);
  }));

test("a pin that cannot be met is an environment error naming the pin, the host's uv and the cause", () =>
  withRoot(async (root) => {
    const uv = fakeUv({ failure: "no such version" });
    await assert.rejects(
      selectUv({ pin: "<0.1", repository: "relomy/x", root, run: uv.run }),
      {
        message:
          "uv environment error: relomy/x pins uv <0.1, the host's uv is uv 0.14.0, and no matching uv could be provided: no such version",
      },
    );
  }));

test("a uv.toml that cannot be parsed is an environment error naming the host's uv", async () => {
  const uv = fakeUv();
  await assert.rejects(
    selectUvAtCommit({
      show: (name) => (name === "uv.toml" ? "required-version = [" : undefined),
      repository: "relomy/x",
      run: uv.run,
    }),
    /^Error: uv environment error: the uv pin of relomy\/x could not be read, the host's uv is uv 0\.14\.0: .*unfinished array/u,
  );
});

test("a pin with no uv on the host is an environment error", () =>
  withRoot(async (root) => {
    const run: UvCommand = async () => {
      throw new Error("spawn uv ENOENT");
    };
    await assert.rejects(
      selectUv({ pin: "<0.1", root, run }),
      /not available \(.*ENOENT.*\)/,
    );
  }));

test("the sandbox PATH puts a provisioned uv first and leaves the host's alone", () => {
  assert.equal(
    pathWithUv({ binDirectory: "/u/bin", provisioned: true }, "/a:/b"),
    "/u/bin:/a:/b",
  );
  assert.equal(pathWithUv({ provisioned: false }, "/a:/b"), "/a:/b");
  assert.equal(pathWithUv(undefined, "/a:/b"), "/a:/b");
});

test("a git that fails is an error, not a repository without a pin", () => {
  const files: Record<string, string> = {
    "uv.toml": 'required-version = "<1"',
  };
  const git = (args: string[]) => {
    if (args[0] === "ls-tree") {
      if (args[2] === "gone") throw new Error("fatal: not a tree object");
      return files[args.at(-1)!] === undefined ? "" : `${args.at(-1)}\n`;
    }
    return files[args.at(-1)!.split(":")[1]!]!;
  };
  const show = gitShow(git, "start");
  assert.equal(show("uv.toml"), 'required-version = "<1"');
  assert.equal(show("pyproject.toml"), undefined);
  assert.throws(() => gitShow(git, "gone")("uv.toml"), /not a tree object/);
});

test("runs provisioning the same pin at once all get the copy one of them completed", () =>
  withRoot(async (root) => {
    const uv = fakeUv();
    // Each run's download finishes only after every run has begun, so all of them stage a copy of the same version.
    const run: UvCommand = async (file, args, options) => {
      const output = await uv.run(file, args, options);
      if (args[0] === "pip")
        await new Promise((resolve) => setTimeout(resolve, 30));
      return output;
    };
    const selected = await Promise.all(
      [1, 2, 3].map(() => selectUv({ pin: ">=0.13.5,<0.14", root, run })),
    );
    for (const one of selected)
      assert.equal(one.binDirectory, join(root, "uv-0.13.17", "bin"));
    assert.deepEqual(await readdir(root), ["uv-0.13.17"]);
  }));
