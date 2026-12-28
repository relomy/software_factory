import assert from "node:assert/strict";
import test from "node:test";
import { sandboxToolPathSwap } from "./sandbox-tool-path.ts";

test("a tool path that throws does not stop later opens", async () => {
  await assert.rejects(
    sandboxToolPathSwap(() => {
      throw new Error("no tool path");
    }, "model")(async () => "never"),
    /no tool path/u,
  );
  const result = await Promise.race([
    sandboxToolPathSwap(() => "/later", "checks")(async () => "ran"),
    new Promise((resolve) => setTimeout(resolve, 500, "blocked")),
  ]);
  assert.equal(result, "ran");
});
