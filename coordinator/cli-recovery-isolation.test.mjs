// oxlint-disable-next-line import/no-unassigned-import -- Initialize the shared Git test environment before loading fixtures.
import "./test-git-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  appendFile,
  cp,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { coordinatorIdentity } from "./cli-fixture-identity.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

for (const isolated of [true, false])
  test(
    isolated
      ? "CLI recovery fixtures tolerate growing unrelated output in the coordinator checkout"
      : "production CLI recovery refuses a real coordinator identity change",
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "factory-cli-identity-"));
      t.after(() => rm(root, { recursive: true, force: true }));
      // Load the real CLI in a temporary Git repository so this test never mutates the running checkout.
      const host = join(root, "host");
      const coordinator = join(host, "coordinator");
      await cp(new URL("./", import.meta.url), coordinator, {
        recursive: true,
        filter: (path) => !path.split("/").includes("node_modules"),
      });
      await symlink(
        new URL("./node_modules", import.meta.url).pathname,
        join(coordinator, "node_modules")
      );
      await writeFile(join(host, ".gitignore"), "node_modules/\n");
      git(host, "init", "-q", "-b", "main");
      // Detached `git maintenance run --auto` (started by commits here) repacks .git after the test body and races teardown's rm.
      git(host, "config", "maintenance.auto", "false");
      git(host, "config", "gc.auto", "0");
      git(host, "add", ".");
      git(host, "commit", "-q", "-m", "seed");
      const { main } = await import(pathToFileURL(join(coordinator, "cli.ts")));
      const output = join(host, "acceptance.log");
      await writeFile(output, "acceptance started\n");
      const stateDir = join(root, "state");
      const taskPath = join(root, "task.json");
      await writeFile(
        taskPath,
        JSON.stringify({ id: "recovery", input: { head: "b".repeat(40) } })
      );
      const args = ["run", "--task", taskPath, "--state-dir", stateDir];
      const deps = {
        ...(isolated ? { coordinatorIdentity } : {}),
        createPhaseRunner: () => ({
          async run(phase, context) {
            // Model/check output grows after identity capture, just as redirected suite output does.
            await appendFile(output, `${phase}\n`);
            return phase === "implementation"
              ? { result: "implemented", head: context.currentHead }
              : { result: "failed", findings: ["pre-existing check failure"] };
          },
        }),
      };
      const { log, error } = console;
      console.log = () => {};
      console.error = () => {};
      t.after(() => {
        console.log = log;
        console.error = error;
      });
      assert.equal(await main(args, deps), 2);
      const statePath = join(stateDir, "recovery.json");
      const before = await readFile(statePath, "utf8");
      assert.match(await readFile(output, "utf8"), /checks/);
      if (isolated) {
        assert.equal(await main([...args, "--resume-checks"], deps), 2);
        assert.deepEqual(
          JSON.parse(await readFile(statePath, "utf8")).coordinatorIdentity,
          coordinatorIdentity
        );
        const saved = await readFile(statePath, "utf8");
        await assert.rejects(
          main([...args, "--resume-checks"], {
            ...deps,
            coordinatorIdentity: {
              ...coordinatorIdentity,
              commit: "c".repeat(40),
            },
          }),
          /matching task identity/
        );
        assert.equal(await readFile(statePath, "utf8"), saved);
      } else {
        await assert.rejects(
          main([...args, "--resume-checks"], deps),
          /matching task identity/
        );
        assert.equal(await readFile(statePath, "utf8"), before);
      }
    }
  );
