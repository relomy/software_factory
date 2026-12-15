import assert from "node:assert/strict";
import test from "node:test";
import { openBlockersReader } from "./issue-blockers.ts";

const read = (pages: unknown) =>
  openBlockersReader(async () => JSON.stringify(pages))("example/fixture", 893);

test("only open blockers are returned, named across repositories", async () => {
  const api = "https://api.github.com/repos";
  assert.deepEqual(
    await read([
      [
        {
          number: 910,
          state: "closed",
          repository_url: `${api}/example/fixture`,
        },
        {
          number: 911,
          state: "open",
          repository_url: `${api}/Example/Fixture`,
        },
      ],
      [{ number: 5, state: "open", repository_url: `${api}/other/repo` }],
    ]),
    ["#911", "other/repo#5"],
  );
});

test("a response of the wrong shape is a failed read", async () => {
  await assert.rejects(read({ message: "Not Found" }), /Unreadable/u);
  await assert.rejects(read([[{ state: "open" }]]), /Unreadable/u);
});
