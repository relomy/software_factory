// The screenshots a browser review leaves behind. The reviewer, and any code of the head it runs, can write
// anything into the screenshot directory, so the host keeps only what it has checked.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  mkdir,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { withBrowserRunner, type AgentRun } from "./browser-review-fixtures.ts";

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const png = (body: string) => Buffer.concat([SIGNATURE, Buffer.from(body)]);
const screenshotDirectory = (run: AgentRun) =>
  /`([^`]*\/screenshots)`/u.exec(run.promptArgs.browserValidation!)![1]!;

interface Retention {
  status: string;
  repository: string;
  playwright: string;
  codeCommit?: string;
  screenshots: { name: string; path: string; bytes: number }[];
  rejected: { name: string; reason: string }[];
}
const retention = (evidence: Record<string, unknown>[]) =>
  evidence.flatMap(
    (item) => (item.browserValidation as Retention | undefined) ?? [],
  );

test("selected screenshots are copied into private run evidence and listed with the review", () =>
  withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          const directory = screenshotDirectory(run);
          await writeFile(join(directory, "nav-after-click.png"), png("one"));
          await writeFile(join(directory, "narrow.png"), png("two"));
        },
      },
    },
    async (harness) => {
      await harness.review();

      const [record] = retention(harness.evidence);
      assert.equal(record!.status, "ready");
      assert.equal(record!.repository, "relomy/dk_dashboard");
      assert.equal(record!.playwright, "1.65.1");
      assert.deepEqual(record!.rejected, []);
      assert.deepEqual(
        record!.screenshots.map(({ name, bytes }) => ({ name, bytes })),
        [
          { name: "narrow.png", bytes: 11 },
          { name: "nav-after-click.png", bytes: 11 },
        ],
      );
      for (const { name, path } of record!.screenshots) {
        assert.match(
          path,
          new RegExp(
            `^evidence/review-7/screenshots/review-attempt-001-[0-9a-f-]{36}/${name}$`,
            "u",
          ),
        );
        const absolute = join(harness.stateDirectory, path);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Check one retained file at a time.
        assert.equal((await stat(absolute)).mode & 0o777, 0o600);
        // oxlint-disable-next-line eslint/no-await-in-loop -- Check one retained file at a time.
        assert.equal((await stat(join(absolute, ".."))).mode & 0o777, 0o700);
      }
      assert.deepEqual(
        await readFile(
          join(harness.stateDirectory, record!.screenshots[0]!.path),
        ),
        png("two"),
      );
    },
  ));

test("links, special files, other content, oversize files and unsafe names are rejected with a reason", () => {
  let secret = "";
  return withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          const directory = screenshotDirectory(run);
          await symlink(secret, join(directory, "link.png"));
          await link(secret, join(directory, "hardlink.png"));
          execFileSync("mkfifo", [join(directory, "pipe.png")]);
          await mkdir(join(directory, "folder.png"));
          await writeFile(join(directory, "text.png"), "not a picture");
          await writeFile(join(directory, "notes.txt"), png("x"));
          await writeFile(join(directory, "with space.png"), png("x"));
          await writeFile(
            join(directory, "large.png"),
            Buffer.concat([SIGNATURE, Buffer.alloc(5 * 1024 * 1024)]),
          );
        },
      },
    },
    async (harness) => {
      secret = join(harness.root, "host-secret.png");
      await writeFile(secret, png("host secret"));
      await harness.review();

      const [record] = retention(harness.evidence);
      assert.deepEqual(record!.screenshots, []);
      assert.deepEqual(
        Object.fromEntries(
          record!.rejected.map(({ name, reason }) => [name, reason]),
        ),
        {
          "folder.png": "not a regular file",
          "hardlink.png": "has another hard link",
          "large.png": "larger than 5 MB",
          "link.png": "not a regular file",
          "notes.txt": "not a .png file with a safe name",
          "pipe.png": "not a regular file",
          "text.png": "not a PNG image",
          "with space.png": "not a .png file with a safe name",
        },
      );
      await assert.rejects(
        readdir(join(harness.stateDirectory, "evidence", "review-7")),
        { code: "ENOENT" },
        "nothing was copied",
      );
    },
  );
});

test("at most twelve screenshots are kept", () =>
  withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          const directory = screenshotDirectory(run);
          await Promise.all(
            Array.from({ length: 14 }, (_, index) =>
              writeFile(
                join(directory, `shot-${String(index).padStart(2, "0")}.png`),
                png("x"),
              ),
            ),
          );
        },
      },
    },
    async (harness) => {
      await harness.review();

      const [record] = retention(harness.evidence);
      assert.equal(record!.screenshots.length, 12);
      assert.deepEqual(record!.rejected, [
        { name: "shot-12.png", reason: "over the limit of 12 screenshots" },
        { name: "shot-13.png", reason: "over the limit of 12 screenshots" },
      ]);
    },
  ));

test("a screenshot directory replaced by a link to a host directory yields nothing", () => {
  let hostDirectory = "";
  return withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          const directory = screenshotDirectory(run);
          await rm(directory, { recursive: true });
          await symlink(hostDirectory, directory);
        },
      },
    },
    async (harness) => {
      hostDirectory = join(harness.root, "host-pictures");
      await mkdir(hostDirectory);
      await writeFile(join(hostDirectory, "private.png"), png("private"));
      await harness.review();

      const [record] = retention(harness.evidence);
      assert.deepEqual(record!.screenshots, []);
      assert.deepEqual(record!.rejected, [
        {
          name: "screenshots",
          reason: "not the directory the coordinator created",
        },
      ]);
    },
  );
});

test("a screenshot directory the host cannot read is recorded, and the review keeps its outcome", () => {
  let directory = "";
  return withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          directory = screenshotDirectory(run);
          await writeFile(join(directory, "unreadable.png"), png("x"));
          await chmod(directory, 0o000);
        },
      },
    },
    async (harness) => {
      try {
        const result = await harness.review();

        assert.equal(result.result, "reviewed");
        const [record] = retention(harness.evidence);
        assert.deepEqual(record!.screenshots, []);
        assert.equal(record!.rejected[0]!.name, "screenshots");
        assert.match(
          record!.rejected[0]!.reason,
          /could not be kept: .*EACCES/u,
        );
      } finally {
        await chmod(directory, 0o700);
      }
    },
  );
});

test("screenshots saved before a review failed are still retained", () =>
  withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          await writeFile(
            join(screenshotDirectory(run), "before-failure.png"),
            png("x"),
          );
          throw new Error("agent crashed");
        },
      },
    },
    async (harness) => {
      await assert.rejects(harness.review(), /Claude invocation failed/u);

      const [record] = retention(harness.evidence);
      assert.deepEqual(
        record!.screenshots.map((screenshot) => screenshot.name),
        ["before-failure.png"],
      );
    },
  ));

test("the screenshots are recorded at the commit they were taken at, not the one the reviewer reached after", () => {
  const taken = "a".repeat(40);
  const afterFix = "b".repeat(40);
  // The fixture's own head until the screenshots exist; the first ask after them is right after the turn that took them,
  // and the fix lands in the turns after that.
  let stage: "setup" | "taken" | "fixed" = "setup";
  return withBrowserRunner(
    {
      script: {
        head: () => {
          if (stage === "setup") return undefined;
          const head = stage === "taken" ? taken : afterFix;
          stage = "fixed";
          return head;
        },
        agent: async (run: AgentRun) => {
          await writeFile(join(screenshotDirectory(run), "home.png"), png("x"));
          stage = "taken";
        },
      },
    },
    async (harness) => {
      await harness.review();

      const [record] = retention(harness.evidence);
      assert.equal(record!.codeCommit, taken);
    },
  );
});

test("past the cap, before images are dropped first and every after image is kept", () =>
  withBrowserRunner(
    {
      script: {
        agent: async (run: AgentRun) => {
          const directory = screenshotDirectory(run);
          for (let index = 0; index < 8; index++)
            for (const prefix of ["before--", ""])
              // oxlint-disable-next-line eslint/no-await-in-loop -- Write one file at a time.
              await writeFile(
                join(directory, `${prefix}route-${index}--390.png`),
                png(prefix),
              );
        },
      },
    },
    async (harness) => {
      await harness.review();

      const [record] = retention(harness.evidence);
      const names = record!.screenshots.map(({ name }) => name);
      assert.equal(names.length, 12);
      assert.equal(
        names.filter((name) => !name.startsWith("before--")).length,
        8,
      );
      assert.equal(
        names.filter((name) => name.startsWith("before--")).length,
        4,
      );
      assert.deepEqual(
        record!.rejected.map(({ name }) => name).toSorted(),
        [4, 5, 6, 7].map((index) => `before--route-${index}--390.png`),
      );
    },
  ));
