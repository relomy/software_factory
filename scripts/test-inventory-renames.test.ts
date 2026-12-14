import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { fixtureRepo, type Fixture } from "./test-inventory-fixture.ts";
import { detectRenames } from "./test-inventory-renames.ts";
import { git } from "./test-inventory-worktree.ts";

const BODY = Array.from({ length: 12 }, (_, i) => `const v${i} = ${i};\n`).join(
  "",
);

function fixture(t: TestContext, base: Record<string, string>): Fixture {
  const f = fixtureRepo(base);
  t.after(() => f.dispose());
  return f;
}

test("detectRenames maps each renamed head path to its base path", (t) => {
  const f = fixture(t, { "old.ts": BODY, "keep.ts": "export const k = 1;\n" });
  f.move("old.ts", "dir/new.ts");
  f.write({ "dir/new.ts": BODY + "const extra = 1;\n" });
  assert.deepEqual(
    [...detectRenames(f.root, "HEAD")],
    [["dir/new.ts", "old.ts"]],
  );
});

test("detectRenames ignores copies, additions and unrelated replacements", (t) => {
  const f = fixture(t, { "old.ts": BODY, "gone.ts": "export const g = 1;\n" });
  f.write({
    "copy.ts": BODY,
    "fresh.ts": "export const unrelated = 'nothing in common';\n",
  });
  f.remove("gone.ts");
  assert.equal(detectRenames(f.root, "HEAD").size, 0);
});

test("detectRenames counts untracked files and leaves the caller's index alone", (t) => {
  const f = fixture(t, { "old.ts": BODY });
  f.move("old.ts", "new.ts");
  const before = git(f.root, ["status", "--porcelain=v1"]);
  assert.deepEqual([...detectRenames(f.root, "HEAD")], [["new.ts", "old.ts"]]);
  assert.equal(git(f.root, ["status", "--porcelain=v1"]), before);
});
