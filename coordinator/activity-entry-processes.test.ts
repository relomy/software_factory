import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { LABEL, withFixture } from "./activity-process-fixture.ts";
import { listLeases } from "./lease.ts";
import { git } from "../scripts/test-support/scratch-git-repo.ts";
import {
  arrayAt,
  readJson,
  valueAt,
} from "../scripts/test-support/json-reader.ts";

test(
  "alternate-directory execution and supported recovery work beside a managed run, with visible skips; a canonical alias is still managed",
  { timeout: 120_000 },
  () =>
    withFixture(async (fixture) => {
      const { root, launch, start, labels, calls, aliases, source, codexHome } =
        fixture;
      const head = git(source, "rev-parse", "HEAD");
      const taskPath = join(root, "task.json");
      await writeFile(
        taskPath,
        JSON.stringify({
          id: "manual-one",
          title: "Manual",
          request: "Do it.",
          input: { head, sourceIssue: { repo: "o/r", issue: 7 } },
        }),
      );
      await mkdir(join(root, "alt"));
      const manual = (...extra: string[]) => [
        "run",
        "--task",
        taskPath,
        "--repo",
        source,
        "--runner",
        "sandcastle",
        "--model",
        "m",
        "--codex-home",
        codexHome,
        "--branch",
        "factory/manual-one",
        ...extra,
      ];
      const alternate = ["--state-dir", join(root, "alt")];

      const managed = start("a", 7, { barriers: ["accepted"] });
      await managed.reached("accepted");

      const aliased = await launch("x", manual("--state-dir", aliases[0])).done;
      assert.notEqual(aliased.code, 0);
      assert.match(aliased.stderr, /single-active-task lease/);

      const failed = await launch("u1", manual(...alternate), {
        env: { ACTIVITY_CHECKS_FAIL: "1" },
      }).done;
      assert.notEqual(failed.code, 0);
      assert.match(failed.stderr, /skipped \(alternate-state-directory/);
      const resumed = await launch(
        "u2",
        manual("--resume-checks", ...alternate),
      ).done;
      assert.equal(resumed.code, 0, resumed.stderr);
      assert.match(resumed.stderr, /skipped \(alternate-state-directory/);
      const saved = readJson(
        await readFile(join(root, "alt", "manual-one.json"), "utf8"),
      );
      assert.equal(valueAt(saved, "status"), "human-review");
      assert.equal(arrayAt(saved, "activityHistory").length, 1);
      assert.deepEqual(await listLeases(join(root, "alt")), []);
      // No transport and no label call for either unmanaged run; the managed label stays.
      assert.equal(
        (await calls()).some((line) => /^(x|u1|u2) /.test(line)),
        false,
      );
      assert.equal((await labels()).includes(LABEL), true);

      await managed.release("accepted");
      assert.equal((await managed.done).code, 0);
      assert.deepEqual(await labels(), ["bug"]);
    }),
);
