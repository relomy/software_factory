// --into-existing: a move of selected symbols into a head file that already
// exists at the base ref. The moved symbols are compared with their head
// counterparts, and the destination's own content with itself at base.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  fixture,
  lastLine,
  pair,
  passes,
  prove,
} from "./test-inventory-move-fixture.ts";

const CHECK = `export function check(destination) {
  if (!destination.includes("://")) return;
  return helper(destination);
}
`;

const VALIDATION = `import { helper } from "./helper.ts";

${CHECK}
export function validate(value) {
  return value + 1;
}
`;

const PUBLISHER = `// Publishes to the destination.
import { helper } from "./helper.ts";
import { check, validate } from "./validation.ts";

export function publish(destination) {
  check(destination);
  return validate(helper(destination));
}
`;

const MOVED_VALIDATION = `export function validate(value) {
  return value + 1;
}
`;

function publisherWith(check: string, publish = "") {
  return `// Publishes to the destination.
import { helper } from "./helper.ts";
import { validate } from "./validation.ts";

${check}
export function publish(destination) {
  check(destination);
  return validate(helper(destination));${publish}
}
`;
}

function moved(t: TestContext, publisher = publisherWith(CHECK)) {
  const f = fixture(t, {
    "helper.ts": "export function helper(value) {\n  return value;\n}\n",
    "validation.ts": VALIDATION,
    "publisher.ts": PUBLISHER,
  });
  f.write({ "validation.ts": MOVED_VALIDATION, "publisher.ts": publisher });
  return f;
}

const into = (rest = {}) =>
  pair("validation.ts", "publisher.ts", {
    symbols: ["check"],
    intoExisting: true,
    ...rest,
  });

test("an unchanged move into an existing file that imports what it needs passes", (t) => {
  const f = moved(t);
  const { exitCode, output } = prove(f, [into()], [], { noAdvisory: true });
  passes(output, exitCode);
  assert.match(
    output,
    /existing code of publisher\.ts -> publisher\.ts\n  tolerated: 1 moved-in import\n\s+\[moved-in import\] check from \.\/validation\.ts/,
  );
  assert.match(output, /move proof: 1 pair, 0 differences/);
});

test("without --into-existing the destination's own code still counts as added", (t) => {
  const f = moved(t);
  const { exitCode, output } = prove(f, [into({ intoExisting: false })]);
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /\[added\]\n\s+\+ publisher\.ts:\d+: export function publish/,
  );
});

test("a changed statement in the moved body fails under the moved symbol", (t) => {
  const changed = CHECK.replace("return helper", "return helper.call");
  const f = moved(t, publisherWith(changed));
  for (const stripTypes of [false, true]) {
    const { exitCode, output } = prove(f, [into()], [], {
      noAdvisory: true,
      stripTypes,
    });
    assert.equal(exitCode, 1, output);
    assert.match(
      output,
      /pair 1: validation\.ts \(symbols check\) -> publisher\.ts\n  \[[^\]]+\][^\n]*\n\s+\+ publisher\.ts:7:   return helper\.call/,
    );
    assert.doesNotMatch(output, /existing code of [^]*\[(added|changed)\]/);
  }
});

test("a change to the destination's own code fails", (t) => {
  const f = moved(t, publisherWith(CHECK, "\n  helper(destination);"));
  const { exitCode, output } = prove(f, [into()], [], { noAdvisory: true });
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /existing code of publisher\.ts -> publisher\.ts\n[^]*?\n  \[added\]\n\s+\+ publisher\.ts:\d+:   helper\(destination\);/,
  );
  assert.match(
    lastLine(output) ?? "",
    /RESULT: FAIL \(exit 1\): move proof: 1 difference/,
  );
});

test("an import the destination changes beyond the move fails", (t) => {
  const f = moved(
    t,
    publisherWith(CHECK).replace(
      'import { helper } from "./helper.ts";',
      'import { helper } from "./other.ts";',
    ),
  );
  f.write({ "other.ts": "export function helper() {}\n" });
  const { exitCode, output } = prove(f, [into()], [], { noAdvisory: true });
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /existing code of publisher\.ts -> publisher\.ts\n[^]*\[import specifier edit\] \.\/helper\.ts -> \.\/other\.ts/,
  );
  // The moved code reads helper too, so its own pair reports the new target.
  assert.match(
    output,
    /pair 1: validation\.ts \(symbols check\)[^]*\[import specifier edit\]/,
  );
});

test("the import a moved symbol needs may be added to the destination", (t) => {
  const f = fixture(t, {
    "helper.ts": "export function helper(value) {\n  return value;\n}\n",
    "validation.ts": VALIDATION,
    "publisher.ts": `import { check } from "./validation.ts";

export function publish(destination) {
  return check(destination);
}
`,
  });
  f.write({
    "validation.ts": MOVED_VALIDATION,
    "publisher.ts": `import { helper } from "./helper.ts";

${CHECK}
export function publish(destination) {
  return check(destination);
}
`,
  });
  const { exitCode, output } = prove(f, [into()], [], { noAdvisory: true });
  passes(output, exitCode);
  assert.match(output, /\[added import\] \.\/helper\.ts/);
});

test("a strip flag of the destination's own code is listed once, under that code", (t) => {
  const cast = "\n  return (destination as Target).length;";
  const f = fixture(t, {
    "helper.ts": "export function helper(value) {\n  return value;\n}\n",
    "validation.ts": VALIDATION,
    "publisher.ts": PUBLISHER.replace(
      "return validate(helper(destination));",
      `validate(helper(destination));${cast}`,
    ),
  });
  f.write({
    "validation.ts": MOVED_VALIDATION,
    "publisher.ts": publisherWith(CHECK, cast).replace(
      "return validate(helper(destination));",
      "validate(helper(destination));",
    ),
  });
  const { exitCode, output } = prove(f, [into()], [], { stripTypes: true });
  passes(output, exitCode, 1);
  assert.match(
    output,
    /pair 1: validation\.ts \(symbols check\) -> publisher\.ts\nexisting code of publisher\.ts -> publisher\.ts\n[^]*\[erased cast parentheses\] publisher\.ts:\d+/,
  );
});

test("a name the destination already imports from elsewhere fails the moved code", (t) => {
  const f = fixture(t, {
    "helper.ts": "export function helper(value) {\n  return value;\n}\n",
    "other.ts": "export function helper() {}\n",
    "validation.ts": VALIDATION,
    "publisher.ts": `import { helper } from "./other.ts";
import { check } from "./validation.ts";

export function publish(destination) {
  return check(helper(destination));
}
`,
  });
  f.write({
    "validation.ts": MOVED_VALIDATION,
    "publisher.ts": `import { helper } from "./other.ts";

${CHECK}
export function publish(destination) {
  return check(helper(destination));
}
`,
  });
  const { exitCode, output } = prove(f, [into()], [], { noAdvisory: true });
  assert.equal(exitCode, 1, output);
  assert.match(
    output,
    /pair 1: validation\.ts \(symbols check\)[^]*\[import specifier edit\] \.\/helper\.ts -> \.\/other\.ts/,
  );
});

test("--into-existing refuses a new head, a missing selection, and a head paired otherwise", (t) => {
  const f = moved(t);
  f.write({ "fresh.ts": CHECK });
  assert.throws(
    () => prove(f, [into({ head: "fresh.ts" })]),
    /--into-existing: fresh\.ts is not in HEAD; a new head file needs no --into-existing/,
  );
  assert.throws(
    () => prove(f, [into({ symbols: [] })]),
    /--into-existing needs a --symbol or --test on its --pair/,
  );
  assert.throws(
    () => prove(f, [into(), pair("publisher.ts", "publisher.ts")]),
    /--into-existing already compares publisher\.ts with itself at HEAD; drop --pair publisher\.ts=publisher\.ts/,
  );
  assert.throws(
    () =>
      prove(f, [
        into(),
        pair("publisher.ts", "validation.ts", { symbols: ["publish"] }),
      ]),
    /--into-existing: publisher\.ts is also the base file of a --pair/,
  );
  assert.throws(
    () =>
      prove(f, [
        into(),
        pair("validation.ts", "publisher.ts", { symbols: ["validate"] }),
      ]),
    /--into-existing: every --pair into publisher\.ts needs it; add it to --pair validation\.ts=publisher\.ts/,
  );
});

test("the command line takes --into-existing after a --pair", (t) => {
  const f = moved(t);
  const cli = join(import.meta.dirname, "test-inventory.ts");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, "--base", "HEAD", ...args], {
      cwd: f.root,
      encoding: "utf8",
    });
  const ok = run(
    "--no-advisory",
    "--pair",
    "validation.ts=publisher.ts",
    "--symbol",
    "check",
    "--into-existing",
  );
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.equal(lastLine(ok.stdout), "RESULT: PASS");
  const early = run("--into-existing", "--pair", "validation.ts=publisher.ts");
  assert.equal(early.status, 2);
  assert.match(early.stderr, /--into-existing must follow a --pair/);
  const help = run("--help");
  assert.match(help.stdout, /--into-existing/);
});
