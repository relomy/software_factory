// The review's base server under a real Seatbelt sandbox: the host stops it, and the child it spawned, which a signal
// from a second `exec` cannot do because Seatbelt refuses a signal from another sandbox instance. Skipped without
// macOS Seatbelt.
// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { serveBase } from "./browser-review-runner.ts";
import {
  machSeatbeltSkipReason,
  withSeatbeltSandbox,
} from "./seatbelt-mach-fixtures.ts";
import { tagForBase, hostProcesses, stopTagged } from "./tagged-processes.ts";

// A server that answers on `--port` and spawns a child, as a dev server with a watcher does.
const SERVER = `node -e 'const port = process.argv[process.argv.indexOf("--port") + 1]; require("child_process").spawn("sleep", ["300"], { stdio: "ignore" }); require("http").createServer((_, reply) => reply.end("ok")).listen(Number(port), "127.0.0.1")' --`;

const carriers = async (tag: string) =>
  (await hostProcesses.list()).filter(
    (entry) => entry.command.includes(tag) && !entry.state.startsWith("Z"),
  );

test(
  "the host stops a server under Seatbelt and the child it spawned",
  { skip: machSeatbeltSkipReason(), timeout: 60_000 },
  () =>
    withSeatbeltSandbox({}, async (sandbox) => {
      const tag = tagForBase();
      const served = await serveBase(sandbox, {
        directory: process.cwd(),
        serverCommand: SERVER,
        deadlineMs: 30_000,
        tag,
        stop: () => stopTagged(tag),
      });
      assert.ok("url" in served, JSON.stringify(served));
      const [leader] = (await carriers(tag)).filter(
        (entry) => entry.pgid === entry.pid && entry.command.includes(": "),
      );
      assert.ok(leader, "the server's process group leader is running");
      const group = (await hostProcesses.list()).filter(
        (entry) => entry.pgid === leader.pid,
      );
      assert.ok(
        group.some((entry) => entry.command.includes("sleep 300")),
        "the server's child is in its group",
      );

      await stopTagged(tag);

      assert.deepEqual(await carriers(tag), []);
      const left = (await hostProcesses.list()).filter(
        (entry) => entry.pgid === leader.pid && !entry.state.startsWith("Z"),
      );
      assert.deepEqual(left, []);
      await assert.rejects(
        fetch(served.url, { signal: AbortSignal.timeout(1000) }),
      );
    }),
);

test(
  "the host stops a setup command that outlasts the cap, and what it started",
  { skip: machSeatbeltSkipReason(), timeout: 60_000 },
  () =>
    withSeatbeltSandbox({}, async (sandbox) => {
      const tag = tagForBase();
      // As the base's setup runs: abandoned by the caller at the cap, still running in the sandbox.
      const running = sandbox.exec(`: ${tag}; sh -c 'sleep 300 & wait'`);
      running.catch(() => {});
      for (let wait = 0; wait < 100; wait++) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Polls the host's process table.
        if ((await carriers(tag)).length) break;
        // oxlint-disable-next-line eslint/no-await-in-loop -- As above.
        await pause(50);
      }
      assert.ok((await carriers(tag)).length > 0);

      await stopTagged(tag);

      assert.deepEqual(await carriers(tag), []);
      const sleepers = (await hostProcesses.list()).filter((entry) =>
        entry.command.startsWith("sleep 300"),
      );
      assert.deepEqual(
        sleepers.filter(
          (entry) => entry.ppid === 1 && !entry.state.startsWith("Z"),
        ),
        [],
      );
    }),
);
