import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, lstatSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Always collect in this invocation. Historical logs are never installation authority.
export function collectEvidence(
  revision,
  execute,
  record = () => {},
  platform = process.platform
) {
  if (!/^[a-f0-9]{40}$/.test(revision))
    throw new Error("expected full prepared revision");
  const report = {
    revision,
    startedAt: new Date().toISOString(),
    passed: false,
    commands: [],
  };
  const run = (command, args) => {
    const result = execute(command, args);
    report.commands.push({ command, args, status: result.status });
    record(report, result);
    if (result.status !== 0 || result.error)
      throw new Error("check failed; service must remain stopped");
    return result.stdout ?? "";
  };
  const checkRevision = () => {
    if (run("git", ["rev-parse", "HEAD"]).trim() !== revision)
      throw new Error("checkout revision mismatch; preserve prepared checkout");
    if (run("git", ["status", "--porcelain"]).trim())
      throw new Error("prepared checkout is dirty; preserve it for inspection");
  };
  const counts = (output, expected, full = false) => {
    const result = {};
    for (const key of [
      "tests",
      "pass",
      "fail",
      "cancelled",
      "skipped",
      "todo",
    ]) {
      const matches = [
        ...output.matchAll(new RegExp(`^# ${key} (\\d+)$`, "gm")),
      ];
      if (matches.length !== 1)
        throw new Error("missing or ambiguous test evidence");
      result[key] = Number(matches[0][1]);
    }
    const skips = output
      .split(/\r?\n/)
      .filter((line) =>
        /^\s*(?:ok|not ok) \d+ - .* # SKIP(?:\s|$)/i.test(line)
      );
    const allowed =
      full &&
      platform === "darwin" &&
      result.skipped === 1 &&
      skips.length === 1 &&
      /^ok \d+ - read-only validation preserves failing tests against sibling, harness and dependency mutation # SKIP$/.test(
        skips[0]
      );
    if (
      result.tests < 1 ||
      (expected && result.tests !== expected) ||
      result.pass + result.skipped !== result.tests ||
      result.fail ||
      result.cancelled ||
      (result.skipped && !allowed) ||
      (!result.skipped && skips.length) ||
      result.todo
    )
      throw new Error(
        `failed, skipped or incomplete tests; service must remain stopped${skips.length ? `; skipped: ${skips.join("; ")}` : ""}`
      );
    return result;
  };
  checkRevision();
  run("npm", ["run", "setup"]);
  run("npm", ["run", "format:check"]);
  // Same files as npm test, with TAP instead of dot so skips cannot be hidden.
  report.full = counts(
    run("/bin/bash", [
      "-c",
      "node --test --test-reporter=tap coordinator/*.test.mjs scripts/*.test.mjs",
    ]),
    undefined,
    true
  );
  report.targeted = counts(
    run(process.execPath, [
      "--test",
      "--test-reporter=tap",
      "coordinator/check-temp-seatbelt.test.mjs",
      "coordinator/sandbox-hooks-seatbelt.test.mjs",
    ]),
    2
  );
  checkRevision();
  report.passed = true;
  report.completedAt = new Date().toISOString();
  record(report);
  return report;
}

if (
  process.argv[1] &&
  (process.argv[1] === "-" ||
    import.meta.url === pathToFileURL(process.argv[1]).href)
) {
  let directory;
  try {
    if (
      process.platform !== "darwin" ||
      process.env.HOME !== "/Users/cirunner" ||
      process.getuid() !== lstatSync("/Users/cirunner").uid ||
      process.getuid() === 0
    )
      throw new Error("must collect as cirunner on macOS");
    const checkout = "/Users/cirunner/ci-checkout";
    if (lstatSync(checkout).isSymbolicLink())
      throw new Error("checkout symlink refused");
    process.chdir(checkout);
    mkdirSync("/Users/cirunner/ci-logs", { recursive: true, mode: 0o700 });
    directory = mkdtempSync("/Users/cirunner/ci-logs/service-resume-");
    let index = 0;
    collectEvidence(
      process.argv[2],
      (command, args) =>
        spawnSync(command, args, {
          encoding: "utf8",
          timeout: 1800000,
          maxBuffer: 64 * 1024 * 1024,
        }),
      (report, result) => {
        if (result) {
          const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
          writeFileSync(`${directory}/${++index}.log`, output, { mode: 0o600 });
          process.stdout.write(output);
        }
        writeFileSync(
          `${directory}/evidence.json`,
          JSON.stringify(report, null, 2) + "\n",
          { mode: 0o600 }
        );
      }
    );
    console.log(`Fresh revision-bound checks passed. Evidence: ${directory}`);
  } catch (error) {
    console.error(
      `${error.message}${directory ? `; evidence: ${directory}` : ""}`
    );
    process.exitCode = 1;
  }
}
