// A throwaway git repository for the test inventory tests: one base commit,
// then edits to the working tree as the "head".
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanEnv, git } from "./test-inventory-worktree.ts";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";
import { copySeed, seedDirectorySync } from "./test-support/seed-template.ts";

export const pkg = JSON.stringify({ type: "module" });

export function testFile(...names: string[]): string {
  return [
    `import test from "node:test";`,
    ...names.map((name) => `test(${JSON.stringify(name)}, () => {});`),
    "",
  ].join("\n");
}

export type Fixture = {
  root: string;
  write(files: Record<string, string>): void;
  move(from: string, to: string): void;
  remove(file: string): void;
  run(command: string, args: string[]): void;
  status(): string;
  dispose(): void;
};

export function fixtureRepo(base: Record<string, string>): Fixture {
  const root = mkdtempSync(join(tmpdir(), "test-inventory-fixture-"));
  const write = (files: Record<string, string>) => {
    for (const [file, content] of Object.entries(files)) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), content);
    }
  };
  // The base commit is the same for every fixture with the same `base`, so it is built once per process and copied.
  copySeed(
    seedDirectorySync(JSON.stringify(base), (directory) => {
      createScratchRepo(directory);
      for (const [file, content] of Object.entries({
        "package.json": pkg,
        ...base,
      })) {
        mkdirSync(dirname(join(directory, file)), { recursive: true });
        writeFileSync(join(directory, file), content);
      }
      git(directory, ["add", "."]);
      git(directory, ["commit", "-m", "base"]);
    }),
    root,
  );
  return {
    root,
    write,
    move: (from, to) => {
      mkdirSync(dirname(join(root, to)), { recursive: true });
      renameSync(join(root, from), join(root, to));
    },
    remove: (file) => rmSync(join(root, file)),
    run: (command, args) => {
      execFileSync(command, args, {
        cwd: root,
        env: cleanEnv(),
        stdio: "ignore",
      });
    },
    status: () => git(root, ["status", "--porcelain=v1", "--ignored"]),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
