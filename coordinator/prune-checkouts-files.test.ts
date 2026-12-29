/* oxlint-disable eslint/no-await-in-loop -- Fixture steps and assertions run one at a time, in order. */
// Which files and folders of a checkout `prune --clean-checkouts` deletes and which stay. Each keep test breaks one
// condition, so it fails when that check is removed. Fixture state directories and temporary git repositories only.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmod,
  cp,
  link,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { deflateSync } from "node:zlib";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import { gitChildEnv } from "./git-env.ts";
import {
  file,
  markerOf,
  oldRun,
  withFlag,
  write,
} from "./prune-checkouts-fixture.ts";
import { exists, withPruneState } from "./prune-fixture.ts";
import type { RunFixture } from "./prune-fixture.ts";
import { removeEntry } from "./prune-storage.ts";

// Cleans a checkout prepared by `arrange` and checks that `kept` are still there and `README.md`, which nothing
// changes, is gone: the run was cleaned and only these stayed.
async function assertStay(
  arrange: (run: RunFixture) => Promise<string[] | void>,
  kept: string[] = ["src/app.ts"],
  tracked?: Record<string, string>,
) {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: {
        "src/app.ts": "export const app = 1;\n",
        "README.md": "# app\n",
        ...tracked,
      },
    });
    const paths = (await arrange(run)) ?? kept;
    const result = await withFlag(state);
    assert.equal(result.exitCode, 0, result.text + result.errorText);
    for (const path of paths)
      assert.equal(
        await exists(file(run, path)),
        true,
        `${path}\n${result.text}`,
      );
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
}

test("an edit of the same size and time stays, whatever git's stat settings say", async () => {
  await assertStay(async (run) => {
    git(run.repository, "config", "core.checkStat", "minimal");
    git(run.repository, "config", "core.trustctime", "false");
    const path = file(run, "src/app.ts");
    const { atime, mtime } = await stat(path);
    await writeFile(path, "export const app = 2;\n");
    await utimes(path, atime, mtime);
  });
});

test("skip-worktree and assume-unchanged files stay, edited or not", async () => {
  await assertStay(
    async (run) => {
      git(run.repository, "update-index", "--skip-worktree", "src/app.ts");
      git(run.repository, "update-index", "--assume-unchanged", "other.ts");
      git(run.repository, "update-index", "--skip-worktree", "edited.ts");
      await write(run, "edited.ts", "mine\n");
    },
    ["src/app.ts", "other.ts", "edited.ts"],
    { "other.ts": "o\n", "edited.ts": "e\n" },
  );
});

test("staged content stays: a staged edit, a new staged file and a file only the index changes", async () => {
  await assertStay(
    async (run) => {
      await write(run, "src/app.ts", "staged\n");
      await write(run, "new.ts", "new\n");
      await write(run, "undone.ts", "staged then undone\n");
      git(run.repository, "add", "src/app.ts", "new.ts", "undone.ts");
      await write(run, "undone.ts", "u\n");
    },
    ["src/app.ts", "new.ts", "undone.ts"],
    { "undone.ts": "u\n" },
  );
});

test("a changed executable bit stays, though git is told to ignore modes", async () => {
  await assertStay(
    async (run) => {
      await chmod(file(run, "tool.sh"), 0o755);
      git(run.repository, "add", "tool.sh");
      git(run.repository, "commit", "-q", "-m", "exec");
      git(run.repository, "config", "core.fileMode", "false");
      await chmod(file(run, "tool.sh"), 0o644);
      await chmod(file(run, "src/app.ts"), 0o755);
    },
    ["tool.sh", "src/app.ts"],
    { "tool.sh": "#!/bin/sh\n" },
  );
});

test("a file whose line endings differ from the object stays", async () => {
  await assertStay(async (run) => {
    git(run.repository, "config", "core.autocrlf", "true");
    await rm(file(run, "src/app.ts"));
    git(run.repository, "checkout", "-q", "--", "src/app.ts");
    assert.match(await readFile(file(run, "src/app.ts"), "utf8"), /\r\n/u);
  });
});

test("a file a filter turns back into the object stays, and the filter does not run", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const ran = join(state.stateDirectory, "filter-ran");
    git(
      run.repository,
      "config",
      "filter.f.clean",
      `touch '${ran}'; sed s/2/1/`,
    );
    await write(run, ".git/info/attributes", "* filter=f\n");
    await write(run, "src/app.ts", "export const app = 2;\n");
    await withFlag(state, ["--dry-run"]);
    await withFlag(state);
    assert.equal(await exists(file(run, "src/app.ts")), true);
    assert.equal(await exists(file(run, "README.md")), false);
    assert.equal(await exists(ran), false);
  });
});

const objectPath = (run: RunFixture, path: string) => {
  const oid = git(run.repository, "rev-parse", `HEAD:${path}`);
  return join(run.repository, ".git", "objects", oid.slice(0, 2), oid.slice(2));
};

test("a file whose object is missing stays", async () => {
  await assertStay(async (run) => {
    await unlink(objectPath(run, "src/app.ts"));
  });
});

test("a file whose object holds other bytes stays", async () => {
  await assertStay(async (run) => {
    const path = objectPath(run, "src/app.ts");
    await chmod(path, 0o600);
    await writeFile(path, deflateSync("blob 5\0other"));
  });
});

test("a symlinked parent folder is not followed, and a symlink in place of a file stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: { "src/app.ts": "a\n", "twin.ts": "a\n", "README.md": "r\n" },
    });
    const outside = join(state.stateDirectory, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "app.ts"), "a\n");
    await rm(file(run, "src"), { recursive: true });
    await symlink(outside, file(run, "src"));
    await rm(file(run, "twin.ts"));
    await symlink(join(outside, "app.ts"), file(run, "twin.ts"));
    const result = await withFlag(state);
    assert.equal(await exists(join(outside, "app.ts")), true, result.text);
    assert.equal(await exists(file(run, "twin.ts")), true, result.text);
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
});

test("a file with a second hard link stays", async () => {
  await assertStay(async (run) => {
    await link(file(run, "src/app.ts"), join(run.runDirectory, "twin"));
  });
});

test("a folder that became its own repository keeps its files", async () => {
  await assertStay(async (run) => {
    git(file(run, "src"), "init", "-q");
  });
});

test("a submodule, an ignored .env, untracked files and ignore files stay", async () => {
  await assertStay(async (run) => {
    await write(run, ".git/info/exclude", ".env\n");
    await write(run, ".env", "SECRET=1\n");
    await write(run, "notes.txt", "mine\n");
    await write(run, "lib/inner.txt", "i\n");
    git(file(run, "lib"), "init", "-q");
    git(file(run, "lib"), "add", "-A");
    git(file(run, "lib"), "commit", "-q", "-m", "inner");
    git(run.repository, "add", "lib");
    git(run.repository, "commit", "-q", "-m", "submodule");
    return [".env", "notes.txt", "lib/inner.txt", ".gitignore"];
  });
});

test("a name the disk spells otherwise than git does stays", async () => {
  await assertStay(
    async (run) => {
      await rename(file(run, "Case.ts"), file(run, "case.ts"));
      // Precomposed in the commit, decomposed on the disk.
      await rename(file(run, "caf\u00e9.ts"), file(run, "cafe\u0301.ts"));
    },
    ["case.ts", "cafe\u0301.ts"],
    { "Case.ts": "c\n", "caf\u00e9.ts": "e\n" },
  );
});

test("a name that is not UTF-8 is not taken for the file that looks like it", async () => {
  await assertStay(async (run) => {
    await write(run, "a\ufffd", "same\n");
    const oid = git(run.repository, "hash-object", "-w", "a\ufffd");
    execFileSync("git", ["update-index", "--index-info"], {
      cwd: run.repository,
      env: gitChildEnv(),
      input: Buffer.concat([
        Buffer.from(`100644 ${oid}\ta`),
        Buffer.from([0xff, 0x0a]),
      ]),
    });
    git(run.repository, "commit", "-q", "-m", "raw name");
    return ["a\ufffd"];
  });
});

test("unusual names go like any other, and lose no leading space or trailing newline", async () => {
  await withPruneState(async (state) => {
    const names = [
      " leading",
      "trailing ",
      "new\nline",
      "tab\there",
      "-dash",
      ':(glob)"q"',
      "\u00fcml",
    ];
    const run = await oldRun(state, "t", {
      tracked: Object.fromEntries(names.map((name) => [name, `${name}!`])),
    });
    const result = await withFlag(state);
    for (const name of names)
      assert.equal(await exists(file(run, name)), false, JSON.stringify(name));
    assert.match(result.text, /checkout cleaned: 7 files/u);
  });
});

test("thousands of files are cleaned", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: Object.fromEntries(
        Array.from({ length: 3000 }, (_, i) => [`d${i % 7}/f${i}`, `${i}\n`]),
      ),
    });
    const result = await withFlag(state);
    assert.match(result.text, /checkout cleaned: 3000 files/u);
    assert.equal(await exists(file(run, "d0")), false);
  });
});

// An index git would not write itself: one entry at a path inside `.git`.
async function craftIndex(run: RunFixture, path: string, oid: string) {
  const header = Buffer.alloc(12);
  header.write("DIRC");
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(1, 8);
  const entry = Buffer.alloc(Math.ceil((62 + path.length + 1) / 8) * 8);
  entry.writeUInt32BE(0o100644, 24);
  Buffer.from(oid, "hex").copy(entry, 40);
  entry.writeUInt16BE(path.length, 60);
  entry.write(path, 62);
  const body = Buffer.concat([header, entry]);
  await writeFile(
    join(run.repository, ".git", "index"),
    Buffer.concat([body, createHash("sha1").update(body).digest()]),
  );
}

test("a crafted commit that names a file inside .git deletes nothing there", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    await write(run, ".git/keep-me", "precious\n");
    const oid = git(run.repository, "hash-object", "-w", ".git/keep-me");
    const tree = (input: string) =>
      execFileSync("git", ["mktree"], {
        cwd: run.repository,
        env: gitChildEnv(),
        encoding: "utf8",
        input,
      }).trim();
    const inner = tree(`100644 blob ${oid}\tkeep-me\n`);
    const root = tree(`040000 tree ${inner}\t.git\n`);
    const commit = git(run.repository, "commit-tree", root, "-m", "crafted");
    git(run.repository, "update-ref", "--no-deref", "HEAD", commit);
    await craftIndex(run, ".git/keep-me", oid);
    await withFlag(state);
    assert.equal(await exists(file(run, ".git/keep-me")), true);
  });
});

for (const [name, arrange] of [
  [
    "borrows objects from another repository",
    async (run: RunFixture) => {
      await write(run, ".git/objects/info/alternates", "/nonexistent\n");
    },
  ],
  [
    "has a linked object store",
    async (run: RunFixture) => {
      const moved = join(run.runDirectory, "objects");
      await rename(file(run, ".git/objects"), moved);
      await symlink(moved, file(run, ".git/objects"));
    },
  ],
  [
    "has a .git that is a link",
    async (run: RunFixture) => {
      const moved = join(run.runDirectory, "dot-git");
      await rename(file(run, ".git"), moved);
      await symlink(moved, file(run, ".git"));
    },
  ],
  [
    "is told its work tree is elsewhere",
    async (run: RunFixture) => {
      // Git ignores `core.worktree` beside a `commondir` file, which only a run that opened a sandbox has.
      await unlink(file(run, ".git/commondir"));
      git(run.repository, "config", "core.worktree", run.runDirectory);
    },
  ],
  [
    "is told its work tree is a folder of its own",
    async (run: RunFixture) => {
      // Git ignores `core.worktree` beside a `commondir` file, which only a run that opened a sandbox has.
      await unlink(file(run, ".git/commondir"));
      git(run.repository, "config", "core.worktree", file(run, "src"));
    },
  ],
  [
    "has a .git file naming a directory elsewhere",
    async (run: RunFixture) => {
      const elsewhere = join(run.runDirectory, "git-elsewhere");
      await rename(file(run, ".git"), elsewhere);
      await writeFile(file(run, ".git"), `gitdir: ${elsewhere}\n`);
    },
  ],
  [
    "takes its objects and refs from a common directory elsewhere",
    async (run: RunFixture) => {
      const elsewhere = join(run.runDirectory, "git-common");
      await cp(file(run, ".git"), elsewhere, { recursive: true });
      await writeFile(file(run, ".git/commondir"), `${elsewhere}\n`);
    },
  ],
] as const)
  test(`a checkout that ${name} is kept whole`, async () => {
    await withPruneState(async (state) => {
      const run = await oldRun(state, "t");
      await arrange(run);
      const result = await withFlag(state);
      assert.equal(await exists(file(run, "README.md")), true, result.text);
      assert.match(result.text, /checkout kept: /u);
      assert.equal(await exists(markerOf(run)), false);
    });
  });

test("a link or a file in place of a tracked link stays", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: { "run.sh": "#!/bin/sh\n", "README.md": "# app\n" },
    });
    await symlink("README.md", file(run, "link"));
    await chmod(file(run, "run.sh"), 0o755);
    git(run.repository, "add", "-A");
    git(run.repository, "commit", "-q", "-m", "link and script");
    const outside = join(state.stateDirectory, "run.sh");
    await rename(file(run, "run.sh"), outside);
    await symlink(outside, file(run, "run.sh"));
    // As a checkout made without symlink support writes it: a file holding the link's target.
    await unlink(file(run, "link"));
    await writeFile(file(run, "link"), "README.md");
    const result = await withFlag(state);
    for (const kept of ["run.sh", "link"])
      assert.equal(await exists(file(run, kept)), true, result.text);
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
});

test("a run directory that is a link out of runtime keeps its checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t");
    const moved = join(state.stateDirectory, "moved");
    await rename(run.runDirectory, moved);
    await symlink(moved, run.runDirectory);
    const result = await withFlag(state);
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.match(result.text, /checkout kept: .*outside runtime/u);
  });
});

test("a run whose record is gone just before cleaning keeps its checkout", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", { directories: ["node_modules"] });
    const result = await withFlag(state, [], {
      remove: async (path) => {
        await removeEntry(path);
        await unlink(join(state.stateDirectory, "t.json"));
      },
    });
    assert.equal(await exists(file(run, "README.md")), true, result.text);
    assert.match(result.text, /checkout kept: no record names it/u);
  });
});

test("emptied folders are not removed through a parent that became a link", async () => {
  await withPruneState(async (state) => {
    const run = await oldRun(state, "t", {
      tracked: { "lib/deep/x.ts": "x\n", "README.md": "# app\n" },
    });
    const outside = join(state.stateDirectory, "outside");
    await mkdir(join(outside, "deep"), { recursive: true });
    await rm(file(run, "lib"), { recursive: true });
    await symlink(outside, file(run, "lib"));
    const result = await withFlag(state);
    assert.equal(await exists(join(outside, "deep")), true, result.text);
    assert.equal(await exists(file(run, "README.md")), false, result.text);
  });
});
