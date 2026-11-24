import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  mkdirSync,
  writeFileSync,
  copyFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { psAvailable } from "../coordinator/test-capabilities.mjs";
import { fakeToken } from "./test-support/fake-token.mjs";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

const runner = resolve("scripts/task-workspace.mjs");

// The workspace supervisor reads process state with /bin/ps, which a Seatbelt
// profile can deny; skip only when that exec is genuinely refused.
const psTest = (name, fn) =>
  test(name, { skip: !psAvailable() && "/bin/ps execution unavailable" }, fn);

// Inject a signal at shell statement boundaries that cannot be reached reliably
// by waiting for a child to announce it has already started.
for (const [stage, needle] of [
  [
    "before clone launch",
    'PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/clone-product.mjs"',
  ],
  [
    "before supervisor launch",
    '  PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/task-workspace.mjs"',
  ],
  ["clone PID handoff", "clone=$!"],
  ["supervisor PID handoff", "  supervisor=$!"],
]) {
  test(`cancellation at ${stage} stops work before workspace removal`, () => {
    const root = mkdtempSync(join(tmpdir(), "handoff-test-"));
    const bin = join(root, "bin");
    const scripts = join(root, "scripts");
    mkdirSync(bin);
    mkdirSync(scripts);
    for (const name of [
      "clone-product.mjs",
      "task-workspace.mjs",
      "manual-product-ci.sh",
      "prepare-handoff.mjs",
    ]) {
      copyFileSync(resolve("scripts", name), join(scripts, name));
    }
    const original = readFileSync(
      resolve("scripts/prepare-product-ci.sh"),
      "utf8"
    );
    assert.ok(original.includes(needle));
    writeFileSync(
      join(scripts, "prepare-product-ci.sh"),
      original.replace(needle, () => `kill -TERM $$\n${needle}`)
    );
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n[ "$1" != clone ] || { mkdir "$4"; sleep 1; }\n`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(bin, "npm"),
      `#!/bin/sh\ntouch "$RUNNER_TEMP/product-started"\n`,
      { mode: 0o755 }
    );
    try {
      const result = spawnSync(
        "sh",
        [join(scripts, "prepare-product-ci.sh"), "pin"],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            GITHUB_WORKSPACE: root,
            GITHUB_SERVER_URL: "https://example.test",
            GITHUB_REPOSITORY: "owner/repo",
            PRODUCT_CHECKOUT_TOKEN: "fixture",
          },
          encoding: "utf8",
          timeout: 15000,
        }
      );
      assert.equal(result.status, 143, result.stderr);
      assert.deepEqual(readdirSync(root).sort(), ["bin", "scripts"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("unknown clone state retains the workspace and cannot verify cleanup", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-unknown-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "node"), "#!/bin/sh\nkill -KILL $$\n", {
    mode: 0o755,
  });
  try {
    const result = spawnSync(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "fixture",
        },
        encoding: "utf8",
        timeout: 10000,
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Clone state unknown; retained workspace/);
    assert.equal(
      readdirSync(root).filter((name) => name.startsWith("product-ci-")).length,
      1
    );
    const verification = spawnSync(
      process.execPath,
      [
        resolve("scripts/verify-workspace.mjs"),
        join(root, "missing-record"),
        "123.1",
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(verification.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

psTest("workflow hands checkout credentials to clone only", () => {
  const root = mkdtempSync(join(tmpdir(), "credential-test-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\n[ "$1" != clone ] || { [ -n "$GIT_CONFIG_VALUE_0" ] || exit 8; mkdir "$4"; }\n`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, "npm"),
    '#!/bin/sh\n[ -z "${PRODUCT_CHECKOUT_TOKEN:-}" ] && [ -z "${GIT_CONFIG_VALUE_0:-}" ] || exit 9\nparent=$(ps -o ppid= -p "$PPID" | tr -d " ")\nps eww -p "$PPID" -p "$parent"\n',
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh\ncase "$1" in *task-workspace.mjs) [ -z "\${PRODUCT_CHECKOUT_TOKEN:-}" ] || exit 9;; esac\n[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"\n`,
    { mode: 0o755 }
  );
  try {
    const result = spawnSync(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "unique-canary-token-82457",
        },
        encoding: "utf8",
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /task-workspace\.mjs/);
    assert.match(result.stdout, /manual-product-ci\.sh/);
    assert.doesNotMatch(
      result.stdout,
      /unique-canary-token-82457|PRODUCT_CHECKOUT_TOKEN|GIT_CONFIG_VALUE_0/
    );
    assert.deepEqual(readdirSync(root), ["bin"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("clone failure and supervisor startup failure remove only the allocated workspace", () => {
  for (const fail of ["clone", "supervisor"]) {
    const root = mkdtempSync(join(tmpdir(), "prepare-failure-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(root, "unrelated"), "keep");
    writeFileSync(
      join(bin, "git"),
      `#!/bin/sh\n${fail === "clone" ? "exit 7" : 'mkdir "$4"'}\n`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(bin, "node"),
      `#!/bin/sh\ncase "$1" in *task-workspace.mjs) exit 127;; esac\nexec ${process.execPath} "$@"\n`,
      { mode: 0o755 }
    );
    try {
      const result = spawnSync(
        "sh",
        [resolve("scripts/prepare-product-ci.sh"), "pin"],
        {
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            RUNNER_TEMP: root,
            GITHUB_WORKSPACE: process.cwd(),
            GITHUB_SERVER_URL: "https://example.test",
            GITHUB_REPOSITORY: "owner/repo",
            PRODUCT_CHECKOUT_TOKEN: "fixture",
          },
          encoding: "utf8",
        }
      );
      assert.notEqual(result.status, 0);
      assert.deepEqual(readdirSync(root).sort(), ["bin", "unrelated"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("authenticated clone does not persist its header or token in git config", () => {
  const root = mkdtempSync(join(tmpdir(), "clone-config-"));
  const bin = join(root, "bin");
  const source = createScratchRepo(join(root, "source.git"), { bare: true });
  mkdirSync(bin);
  const git = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nif [ "$1" = clone ]; then\n  [ -n "$GIT_CONFIG_VALUE_0" ] || exit 8\n  exec "${git}" clone --no-checkout "$SOURCE_REPO" "$4"\nfi\nexit 0\n`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, "npm"),
    `#!/bin/sh\n"${git}" config --local --list\n`,
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, "node"),
    `#!/bin/sh\n[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"\n`,
    { mode: 0o755 }
  );
  try {
    const result = spawnSync(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          SOURCE_REPO: source,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "unique-clone-secret",
        },
        encoding: "utf8",
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /remote\.origin\.url=/);
    assert.doesNotMatch(
      result.stdout,
      /extraheader|unique-clone-secret|AUTHORIZATION/i
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cancellation during clone removes the allocated workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "prepare-cancel-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    '#!/bin/sh\nprintf "clone-ready\\n"\nexec sleep 60\n',
    { mode: 0o755 }
  );
  const child = spawn("sh", [resolve("scripts/prepare-product-ci.sh"), "pin"], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: root,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_SERVER_URL: "https://example.test",
      GITHUB_REPOSITORY: "owner/repo",
      PRODUCT_CHECKOUT_TOKEN: "fixture",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((fulfill, reject) => {
      child.stdout.once("data", fulfill);
      child.once("exit", () => reject(new Error("clone did not start")));
    });
    const ended = new Promise((fulfill) => child.once("close", fulfill));
    child.kill("SIGTERM");
    assert.equal(await ended, 143);
    assert.deepEqual(readdirSync(root), ["bin"]);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("Actions shell cancellation cleans the task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "actions-signal-"));
  const record = join(root, "record.json");
  const workflow = readFileSync(
    ".github/workflows/manual-product-ci.yml",
    "utf8"
  );
  const command = workflow.match(
    /^        run: (.*prepare-product-ci\.sh.*)$/m
  )[1];
  const shellFile = join(root, "step.sh");
  writeFileSync(shellFile, command);
  const bin = join(root, "bin");
  mkdirSync(bin);
  for (const [name, body] of [
    ["git", '[ "$1" != clone ] || mkdir "$4"'],
    ["npm", ":"],
    ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
  ]) {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const child = spawn("sh", ["-e", shellFile], {
    env: {
      ...process.env,
      RUNNER_TEMP: root,
      TASK_RECORD: record,
      GITHUB_WORKSPACE: process.cwd(),
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      CANCELLATION_HOLD: "true",
      PRODUCT_CHECKOUT_TOKEN: "fixture",
      GITHUB_SERVER_URL: "https://example.test",
      GITHUB_REPOSITORY: "owner/repo",
      PATH: `${bin}:${process.env.PATH}`,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.on("data", (data) => {
    diagnostics += data;
  });
  try {
    await new Promise((fulfill, reject) => {
      child.stdout.on("data", (data) => {
        if (data.toString().includes("phase cancellation-hold")) fulfill();
      });
      child.once("close", () =>
        reject(new Error("hold not reached: " + diagnostics))
      );
    });
    const ended = new Promise((fulfill) => child.once("exit", fulfill));
    child.kill("SIGINT");
    let timeout;
    try {
      await Promise.race([
        ended,
        new Promise((_, reject) => {
          timeout = setTimeout(
            () => reject(new Error("shell did not exit")),
            8000
          );
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
    const verified = spawnSync(
      process.execPath,
      [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
      { encoding: "utf8" }
    );
    assert.equal(verified.status, 0, verified.stderr + diagnostics);
  } finally {
    try {
      process.kill(-JSON.parse(readFileSync(record)).group, "SIGKILL");
    } catch {}
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

psTest(
  "opt-in product hold is signalled and independently verified after cleanup",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "hold-test-"));
    const bin = join(root, "bin");
    mkdirSync(bin);
    for (const [name, body] of [
      ["git", '[ "$1" != clone ] || mkdir "$4"'],
      ["npm", ":"],
      ["node", `[ "$1" = --test ] && exit 0\nexec ${process.execPath} "$@"`],
    ]) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    }
    const record = join(root, "record.json");
    const child = spawn(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "pin"],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          GITHUB_WORKSPACE: process.cwd(),
          TASK_RECORD: record,
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
          CANCELLATION_HOLD: "true",
          CREDENTIAL_PROBE: "true",
          // A runner-like ref that echoes a common word ("fixtures"). The probe
          // fingerprints the token against every window of the launch env, so a
          // short dictionary-word token would match the ref and fail the probe.
          GITHUB_HEAD_REF: "fix/unattended-hook-and-longpath-fixtures", // oxlint-disable-line standards/no-untracked-test-input -- the fixture sets the CI-only variable for the child it launches
          PRODUCT_CHECKOUT_TOKEN: fakeToken(),
          GITHUB_SERVER_URL: "https://example.test",
          GITHUB_REPOSITORY: "owner/repo",
          PATH: `${bin}:${process.env.PATH}`,
        },
        stdio: ["ignore", "pipe", "pipe"],
      }
    );
    let diagnostics = "";
    child.stderr.on("data", (data) => {
      diagnostics += data;
    });
    let output = "";
    try {
      await new Promise((fulfill, reject) => {
        child.stdout.on("data", (data) => {
          output += data;
          if (data.toString().includes("phase cancellation-hold")) fulfill();
        });
        child.once("close", (code, signal) =>
          reject(
            new Error(
              `hold not reached (code ${code}, signal ${signal}); stdout: ${output}; stderr: ${diagnostics}`
            )
          )
        );
      });
      const ended = new Promise((fulfill) => child.once("close", fulfill));
      child.kill("SIGTERM");
      assert.equal(await ended, 143, diagnostics);
      const verified = spawnSync(
        process.execPath,
        [resolve("scripts/verify-workspace.mjs"), record, "123.1"],
        { encoding: "utf8" }
      );
      assert.equal(verified.status, 0, verified.stderr);
      for (const identity of [undefined, "456.1"]) {
        const args = [resolve("scripts/verify-workspace.mjs"), record];
        if (identity) args.push(identity);
        const rejected = spawnSync(process.execPath, args, {
          encoding: "utf8",
        });
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /invalid record/);
      }
    } finally {
      child.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }
);

// Integration fixtures exercise real processes and a task-owned filesystem.

test("prepared task does not pass its handoff to a nested supervisor", () => {
  const root = mkdtempSync(join(tmpdir(), "nested-handoff-"));
  const workspace = join(root, "outer");
  mkdirSync(workspace);
  writeFileSync(join(workspace, ".handoff-release"), "");
  try {
    const nested = `const {spawnSync}=require('node:child_process'); const r=spawnSync(process.execPath, ${JSON.stringify([runner, process.execPath, "-e", "process.exit(0)"])}, {timeout: 1500, encoding:'utf8'}); if (r.error) console.error(r.error.message); process.exit(r.status === 0 ? 0 : 1);`;
    const result = spawnSync(
      process.execPath,
      [runner, "--workspace", workspace, process.execPath, "-e", nested],
      {
        env: {
          ...process.env,
          RUNNER_TEMP: root,
          PREPARE_HANDOFF: "1",
          TASK_RECORD: join(root, "record"),
          GITHUB_RUN_ID: "123",
          GITHUB_RUN_ATTEMPT: "1",
        },
        encoding: "utf8",
        timeout: 8000,
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(readdirSync(root), ["record"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const code of [0, 7]) {
  test(`task workspace is removed after exit ${code}`, () => {
    const root = mkdtempSync(join(tmpdir(), "task-test-"));
    try {
      const result = spawnSync(
        process.execPath,
        [runner, process.execPath, "-e", `process.exit(${code})`],
        { env: { ...process.env, RUNNER_TEMP: root }, timeout: 10000 }
      );
      assert.equal(result.status, code);
      assert.deepEqual(readdirSync(root), []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("cancellation terminates descendants and removes only the task workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  const marker = join(root, "unrelated");
  const { writeFileSync: writeMarker } = await import("node:fs");
  writeMarker(marker, "keep");
  const child = spawn(
    process.execPath,
    [
      runner,
      process.execPath,
      "-e",
      `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'}); process.stdout.write(c.pid + '\\nfixture ready\\n'); setInterval(()=>{},1000)`,
    ],
    {
      env: { ...process.env, RUNNER_TEMP: root },
      stdio: ["ignore", "pipe", "inherit"],
    }
  );
  try {
    const pid = await new Promise((fulfill, reject) => {
      let output = "";
      const finish = (error, reportedPid) => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("error", onError);
        child.off("close", onClose);
        if (error) reject(error);
        else fulfill(reportedPid);
      };
      const fail = (reason) =>
        finish(
          new Error(
            `Descendant PID handshake ${reason}; expected a positive integer followed by a newline; fixture stdout prefix: ${JSON.stringify(output.slice(0, 160))}`
          )
        );
      const onData = (data) => {
        output += data.toString();
        const newline = output.indexOf("\n");
        if (newline === -1) {
          if (output.length > 160)
            fail("exceeded 160 characters without a line");
          return;
        }
        const line = output.slice(0, newline).trim();
        const reportedPid = Number(line);
        if (!/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(reportedPid)) {
          fail("received an invalid PID line");
          return;
        }
        finish(null, reportedPid);
      };
      const onError = (error) => fail(`could not start (${error.code})`);
      const onClose = (code, signal) =>
        fail(
          `closed before a complete PID line (code ${code}, signal ${signal})`
        );
      const timer = setTimeout(() => fail("timed out after 5 seconds"), 5000);
      child.stdout.on("data", onData);
      child.once("error", onError);
      child.once("close", onClose);
    });
    const ended = new Promise((fulfill) => child.once("close", fulfill));
    child.kill("SIGTERM");
    assert.equal(await ended, 143);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(readFileSync(marker, "utf8"), "keep");
    assert.deepEqual(readdirSync(root), ["unrelated"]);
  } finally {
    child.kill("SIGKILL");
    rmSync(root, { recursive: true, force: true });
  }
});

test("deadline terminates a running task and removes its workspace", () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  try {
    const script = `import { runWorkspace } from ${JSON.stringify(new URL(`file://${runner}`).href)}; process.exitCode = await runWorkspace(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {deadlineMs: 150});`;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", script],
      {
        env: { ...process.env, RUNNER_TEMP: root },
        timeout: 10000,
      }
    );
    assert.equal(result.status, 143, result.stderr.toString());
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanup waits for a stubborn group member after its leader exits", () => {
  const root = mkdtempSync(join(tmpdir(), "task-test-"));
  try {
    const script = `const {spawn}=require('node:child_process'); const c=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)"],{stdio:['ignore','pipe','ignore']}); c.stdout.once('data',()=>process.exit(0));`;
    const result = spawnSync(
      process.execPath,
      [runner, process.execPath, "-e", script],
      {
        env: { ...process.env, RUNNER_TEMP: root },
        timeout: 10000,
      }
    );
    assert.equal(result.status, 0, result.stderr.toString());
    assert.deepEqual(readdirSync(root), []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
