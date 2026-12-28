import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  isFactoryText,
  pullRequestBody,
  repairedBody,
  withTextHash,
} from "./publication.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const BLOCK =
  "<!-- software-factory:review-screenshots -->\nCaption\n<!-- /software-factory:review-screenshots -->";
const written = (prBody = "## Summary\nS\n") =>
  withTextHash(
    pullRequestBody({
      prBody,
      task: { id: "issue-8" },
      closes: "#8",
      startingCommit: "abc",
      commit: "def",
    }),
  );

test("the hash goes after the run marker and covers the text before it", () => {
  const body = written("## Summary\nS");
  assert.equal(
    body,
    `## Summary\nS\n\n<!-- software-factory-run:issue-8 -->\n<!-- software-factory-text:sha256:${sha("## Summary\nS")} -->\nCloses #8\nStarting commit: abc\nHead: def\n`,
  );
  assert.equal(isFactoryText(body), true);
});

test("a change to the text, or a footer with no hash, is not the factory's text", () => {
  const body = written();
  assert.equal(isFactoryText(body.replace("S\n", "S edited\n")), false);
  assert.equal(
    isFactoryText(body.replace(/<!-- software-factory-text:[^\n]*\n/u, "")),
    false,
  );
  assert.equal(isFactoryText(undefined), false);
  assert.equal(isFactoryText("no footer at all"), false);
});

test("the Review screenshots block, line endings and trailing space are not part of the text", () => {
  const body = written("## Summary\nS\n\n## Evidence\nE");
  const withBlock = body.replace("E\n", `E\n\n${BLOCK}\n`);
  assert.equal(isFactoryText(withBlock), true);
  assert.equal(isFactoryText(body.replaceAll("\n", "\r\n")), true);
  assert.equal(isFactoryText(body.replace("E\n", "E  \n")), true);
});

test("the hash is a hash of the text as posted, after issue references are repaired", () => {
  const raw = pullRequestBody({
    prBody: "## Summary\nSame cause as #12.\n",
    task: { id: "issue-8" },
    closes: undefined,
    startingCommit: "abc",
    commit: "def",
  });
  const body = withTextHash(repairedBody(raw, {}));
  assert.match(body, /Refs #12/u);
  assert.equal(isFactoryText(body), true);
});

test("writing the hash again replaces the old one", () => {
  const body = written();
  const again = withTextHash(body.replace("S\n", "T\n"));
  assert.equal(again.match(/software-factory-text:/gu)?.length, 1);
  assert.equal(isFactoryText(again), true);
  assert.equal(withTextHash(body), body);
});
