// A manifest entry may pin the commit its review runs at (docs/coordinator/review-replay.md "Pinned heads").
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replay } from "./review-replay-cli.ts";
import {
  entryFromRun,
  parseReplayArguments,
  replayBodyOf,
  replayReviewArguments,
  reviewCommandArguments,
  type ReplayReport,
} from "./review-replay.ts";
import { parseManifest } from "./review-replay-manifest-parser.ts";

const HEAD = "4a70d02fb62e9f17ad9be29ad704833125550732";

const manifestWith = (head?: unknown) =>
  JSON.stringify({
    schemaVersion: 1,
    pullRequests: [
      {
        repository: "a/b",
        number: 1,
        ...(head === undefined ? {} : { head }),
        defects: [],
      },
    ],
  });

test("a manifest entry may carry a head: a full 40-hex sha, lower-cased", () => {
  assert.equal(parseManifest(manifestWith(HEAD)).pullRequests[0]?.head, HEAD);
  assert.equal(
    parseManifest(manifestWith(HEAD.toUpperCase())).pullRequests[0]?.head,
    HEAD,
  );
  const unpinned = parseManifest(manifestWith()).pullRequests[0];
  assert.equal(unpinned !== undefined && "head" in unpinned, false);
});

test("a manifest refuses a head that is not a full sha, naming the entry", () => {
  for (const bad of ["4a70d02f", "main", "", 7, `${HEAD}0`, "g".repeat(40)])
    assert.throws(
      () => parseManifest(manifestWith(bad)),
      /a\/b#1.*head must be a full commit sha/,
    );
});

test("the review command passes --head only when a head is set", () => {
  const facts = {
    number: 7,
    checkout: "/c",
    runner: "sandcastle",
    stateDirectory: "/s",
    provider: "claude",
    model: "m",
  };
  assert.equal(reviewCommandArguments(facts).includes("--head"), false);
  const pinned = reviewCommandArguments({ ...facts, head: HEAD });
  assert.deepEqual(pinned.slice(pinned.indexOf("--replay")).slice(0, 3), [
    "--replay",
    "--head",
    HEAD,
  ]);
  const options = parseReplayArguments([
    "--out",
    "o.json",
    "--provider",
    "claude",
    "--model",
    "m",
  ]);
  const replayFacts = {
    number: 7,
    checkout: "/c",
    stateDirectory: "/s",
    options,
  };
  assert.equal(replayReviewArguments(replayFacts).includes("--head"), false);
  assert.ok(
    replayReviewArguments({ ...replayFacts, head: HEAD }).includes(HEAD),
  );
});

test("the report records the head each entry was reviewed at, and none for an unpinned entry", () => {
  const facts = {
    repository: "a/b",
    number: 1,
    defects: [],
    summary: {},
    runRecordReview: {},
    seconds: 1,
  };
  assert.equal(entryFromRun({ ...facts, head: HEAD }).head, HEAD);
  assert.equal("head" in entryFromRun(facts), false);
});

test("a replay forwards each entry's head to its review and saves it in the report", async (t) => {
  t.mock.method(console, "log", () => {});
  const root = mkdtempSync(join(tmpdir(), "replay-head-test-"));
  try {
    const manifest = join(root, "manifest.json");
    writeFileSync(
      manifest,
      JSON.stringify({
        schemaVersion: 1,
        pullRequests: [
          { repository: "a/b", number: 1, head: HEAD, defects: [] },
          { repository: "a/b", number: 2, defects: [] },
        ],
      }),
    );
    const out = join(root, "report.json");
    const given: string[][] = [];
    await replay(
      [
        ...["--out", out, "--provider", "claude", "--model", "m"],
        ...["--manifest", manifest, "--checkout", "a/b=/c"],
      ],
      async (reviewArguments) => {
        given.push(reviewArguments);
        return { code: 1, stdout: "refused" };
      },
    );
    assert.equal(given[0]?.[given[0].indexOf("--head") + 1], HEAD);
    assert.equal(given[1]?.includes("--head"), false);
    const report = JSON.parse(readFileSync(out, "utf8")) as ReplayReport;
    assert.equal(report.entries[0]?.head, HEAD);
    assert.equal("head" in (report.entries[1] ?? {}), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the checked-in manifest pins the defects fixed before merge to the commit that held them", () => {
  const manifest = parseManifest(
    readFileSync(
      new URL("review-replay-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const heads = Object.fromEntries(
    manifest.pullRequests.flatMap(({ repository, number, head }) =>
      head === undefined ? [] : [[`${repository}#${number}`, head]],
    ),
  );
  assert.deepEqual(heads, {
    "relomy/software_factory#1124": HEAD,
    "relomy/software_factory#1128": "f2d3e13702974cea89d7ffa1ce07385de1d988a7",
    "relomy/software_factory#1130": "58bc00f9cc98cb6447fda82beaa6fe3e3d0de6a1",
    "relomy/software_factory#1171": "88aac6d67055a695ba051a413bed01f1e48761ad",
    "relomy/software_factory#1179": "9fd739dceb8bbd70814771ddcd46e0cda5bdd1da",
    "relomy/factory_ops#174": "ca678caca4b52e1b9450b3ec6e8fd02cd0c9f635",
    "relomy/factory_ops#176": "d8009f7f7ca99083862102e9c0f2280da87e5868",
  });
  const limited = manifest.pullRequests
    .find(({ number }) => number === 1124)
    ?.defects.find(({ id }) => id === "implement-test-cannot-fail");
  assert.equal(limited?.limitedBy, "PR body says it is fixed");
});

const AUDIT_ROW = {
  command:
    "node scripts/run-unit-tests.mjs scripts/run-unit-tests-cleanup.test.ts",
  error:
    "The sandbox denies /bin/ps (`spawnSync /bin/ps EPERM`), so the ps-dependent tests could not run.",
};

const auditedEntry = (audit: unknown, defectId = "reviewer-ps-denied") => {
  const manifest = parseManifest(
    readFileSync(
      new URL("review-replay-manifest.json", import.meta.url),
      "utf8",
    ),
  );
  const defects = manifest.pullRequests
    .flatMap((pr) => pr.defects)
    .filter(({ id }) => id === defectId);
  return entryFromRun({
    repository: "relomy/software_factory",
    number: 1128,
    defects,
    summary: {
      phases: [
        {
          kind: "review",
          submissions: {
            available: true,
            attempts: [
              {
                status: "accepted",
                submitted: {
                  result: "reviewed",
                  summary: "ok",
                  findings: [],
                  criteria: [],
                  audit,
                },
              },
            ],
          },
        },
      ],
    },
    runRecordReview: {},
    seconds: 1,
  });
};

test("the review's audit tables are scored: couldNotRun, defects and risks, naming the table", () => {
  const ps = auditedEntry({ couldNotRun: [AUDIT_ROW] }).defects[0];
  assert.equal(ps?.result, "could-not-run");
  assert.match(ps?.matchedText ?? "", /^audit\.couldNotRun: /);
  assert.match(ps?.matchedText ?? "", /EPERM/);
  const viaDefects = auditedEntry({
    defects: [{ defect: "x", detail: "ps denied in the sandbox" }],
  }).defects[0];
  assert.match(viaDefects?.matchedText ?? "", /^audit\.defects: /);
  const viaRisks = auditedEntry({
    risks: [{ risk: "process listing", outcome: "unchecked" }],
  }).defects[0];
  assert.match(viaRisks?.matchedText ?? "", /^audit\.risks: /);
});

test("the audit's commandsRun and claims restate input and are not scored", () => {
  const entry = auditedEntry({
    commandsRun: [{ command: "ps denied", output: "/bin/ps EPERM" }],
    claims: [{ claim: "/bin/ps EPERM process listing" }],
  });
  assert.equal(entry.defects[0]?.matchedText, null);
});

test("the report records which body the review saw", () => {
  const facts = {
    repository: "a/b",
    number: 1,
    defects: [],
    summary: { phases: [] },
    runRecordReview: {},
    seconds: 1,
  };
  assert.equal(
    entryFromRun({ ...facts, body: "as-of-head" }).body,
    "as-of-head",
  );
  assert.equal(entryFromRun({ ...facts, body: "none" }).body, "none");
  assert.equal("body" in entryFromRun(facts), false);
  assert.equal(
    replayBodyOf("x\nreplay pull request body: current\n"),
    "current",
  );
  assert.equal(replayBodyOf("replay pull request body: odd"), undefined);
});
