// The issue images in the prompts: the files of the inputs folder and the images that could not be downloaded.
import assert from "node:assert/strict";
import test from "node:test";
import { buildPhasePrompt, context, task } from "./prompts-fixture.ts";

const images = {
  directory: "/state/inputs/task",
  images: [
    {
      path: "/state/inputs/task/image-1.png",
      alt: "Home mock-up",
      place: "line 3 of the issue body",
    },
  ],
  failures: [
    {
      source: "https://evil.example/a.png",
      alt: "Elsewhere",
      place: "line 5 of the issue body",
      reason: "the host is not a GitHub image host",
    },
  ],
};
const withImages = { ...task, input: { ...task.input, images } };

for (const phase of ["implementation", "review", "correction"])
  test(`the ${phase} prompt names each image file, its alt text and place, and each image that could not be downloaded`, async () => {
    const built = await buildPhasePrompt(phase, withImages, context, [
      "npm test",
    ]);
    const text = String(built.arguments.issueImages);
    assert.ok(text.includes("/state/inputs/task/image-1.png"));
    assert.ok(text.includes("Home mock-up"));
    assert.ok(text.includes("line 3 of the issue body"));
    assert.ok(text.includes("the host is not a GitHub image host"));
    assert.ok(built.template.includes("{{issueImages}}"));
  });

for (const phase of ["implementation", "review", "correction"])
  test(`the ${phase} prompt of an issue without images is the one it was`, async () => {
    const built = await buildPhasePrompt(phase, task, context, ["npm test"]);
    assert.equal(built.arguments.issueImages, "");
    const rendered = built.template.replace(
      /\{\{(\w+)\}\}/gu,
      (_all, name: string) => String(built.arguments[name] ?? ""),
    );
    assert.doesNotMatch(rendered, /Issue images|issue-images/u);
    assert.doesNotMatch(
      built.template.replace("{{issueImages}}", ""),
      /\{\{issueImages\}\}/u,
    );
  });

test("the first turn of a pull request review names each image file", async () => {
  const built = await buildPhasePrompt(
    "review",
    withImages,
    { ...context, prReview: true },
    ["npm test"],
  );
  assert.ok(String(built.arguments.issueImages).includes("image-1.png"));
  assert.ok(built.template.includes("{{issueImages}}"));
});
