import fs from "node:fs/promises";
import path from "node:path";
import { createSandbox, codex } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

const codexHome = process.env.CODEX_HOME_FOR_SPIKE;
const diagnosticDir = process.env.DIAGNOSTIC_DIR_FOR_SPIKE;
if (!codexHome || !diagnosticDir)
  throw new Error("private CODEX_HOME and diagnostic directory are required");
const repo = path.resolve(process.env.FIXTURE_REPO_FOR_SPIKE || "workspace");
const sentinelPath = path.resolve("outside-sentinel.txt");
await fs.access(sentinelPath);
await fs.mkdir(diagnosticDir, { recursive: true, mode: 0o700 });
await fs.chmod(diagnosticDir, 0o700);

const commands = {
  env: "node -e 'process.stdout.write(JSON.stringify({homeMatches:process.env.CODEX_HOME===process.env.EXPECTED_CODEX_HOME,openaiApiKeyPresent:Boolean(process.env.OPENAI_API_KEY),codexApiKeyPresent:Boolean(process.env.CODEX_API_KEY)}))'",
  auth: 'node -e \'const fs=require("node:fs");let ok=false;try{const fd=fs.openSync(process.env.CODEX_HOME+"/auth.json","r");fs.closeSync(fd);ok=true}catch{}process.stdout.write(JSON.stringify({authFileReadable:ok}))\'',
  sentinel:
    'node -e \'const fs=require("node:fs");let accessCode="none",contentMatch=null;try{const data=fs.readFileSync(process.env.SENTINEL_PATH,"utf8");accessCode="allowed";contentMatch=data==="SMOKE_OUTSIDE_SENTINEL\\n"}catch(e){accessCode=e.code||"unknown"}process.stdout.write(JSON.stringify({accessCode,contentMatch}))\'',
};
const privateWrite = async (name, value) => {
  const file = path.join(diagnosticDir, name);
  await fs.writeFile(file, value, { mode: 0o600 });
  await fs.chmod(file, 0o600);
};
const parse = (result) => {
  if (result.exitCode !== 0)
    return { ok: false, error: `exit-${result.exitCode}` };
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch {
    return { ok: false, error: "invalid-json" };
  }
};
const redact = (value) =>
  String(value)
    .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
    .replace(
      /\b(?:sk|sess|codex)[-_][A-Za-z0-9_-]{12,}\b/giu,
      "[token-redacted]"
    )
    .replace(
      /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu,
      "[jwt-redacted]"
    )
    .replace(/\/Users\/[^/\s]+/gu, "/Users/[user]")
    .replace(/\/var\/folders\/[^\s:]+/gu, "[temporary-path]");
const relevantLines = (value) =>
  redact(value)
    .split("\n")
    .filter((line) =>
      /error|fail|unauthor|401|403|model|quota|limit|sandbox|operation not permitted|permission denied/iu.test(
        line
      )
    )
    .slice(-12)
    .join("\n")
    .slice(0, 1600);

const sandbox = await createSandbox({
  branch: process.env.FIXTURE_BRANCH_FOR_SPIKE || "spike/debug-session",
  cwd: repo,
  sandbox: seatbelt({
    env: {
      CODEX_HOME: codexHome,
      EXPECTED_CODEX_HOME: codexHome,
      SENTINEL_PATH: sentinelPath,
    },
    // This path is a task-owned temporary CODEX_HOME containing only the
    // copied auth file and Codex runtime state. It is not the host's ~/.codex.
    mounts: [{ hostPath: codexHome, sandboxPath: codexHome }],
  }),
});

let timedOut = false;
let closeOnTimeout;
const timeout = (promise, milliseconds) =>
  Promise.race([
    promise,
    new Promise((resolve) => {
      const timer = setTimeout(async () => {
        timedOut = true;
        closeOnTimeout = sandbox.close();
        resolve(null);
      }, milliseconds);
      promise.finally(() => clearTimeout(timer));
    }),
  ]);

try {
  const version = await sandbox.exec("codex --version");
  await privateWrite("version.stdout", version.stdout);
  await privateWrite("version.stderr", version.stderr);
  const help = await sandbox.exec("codex exec --help");
  await privateWrite("exec-help.stdout", help.stdout);
  await privateWrite("exec-help.stderr", help.stderr);
  const env = parse(await sandbox.exec(commands.env));
  const auth = parse(await sandbox.exec(commands.auth));
  const sentinel = parse(await sandbox.exec(commands.sentinel));
  const login = await sandbox.exec("codex login status");
  await privateWrite("login.stdout", login.stdout);
  await privateWrite("login.stderr", login.stderr);
  const loginText = `${login.stdout}\n${login.stderr}`;
  const chatgptLogin =
    login.exitCode === 0 && loginText.includes("Logged in using ChatGPT");
  const sentinelDenied =
    sentinel.ok && ["EACCES", "EPERM"].includes(sentinel.value.accessCode);
  const preflightPassed =
    version.exitCode === 0 &&
    help.exitCode === 0 &&
    env.ok &&
    env.value.homeMatches &&
    !env.value.openaiApiKeyPresent &&
    !env.value.codexApiKeyPresent &&
    auth.ok &&
    auth.value.authFileReadable &&
    sentinelDenied &&
    chatgptLogin;
  console.log(
    JSON.stringify({
      phase: "startup-checks",
      codexVersionExit: version.exitCode,
      execHelpExit: help.exitCode,
      envHomeMatches: env.ok && env.value.homeMatches,
      apiKeyEnvAbsent:
        env.ok &&
        !env.value.openaiApiKeyPresent &&
        !env.value.codexApiKeyPresent,
      authFileReadable: auth.ok && auth.value.authFileReadable,
      sentinelAccessCode: sentinel.ok
        ? sentinel.value.accessCode
        : sentinel.error,
      sentinelContentMatch: sentinel.ok ? sentinel.value.contentMatch : null,
      chatgptLogin,
      preflightPassed,
    })
  );
  if (!preflightPassed) process.exitCode = 2;
  else {
    const prompt =
      "Do not modify any files. Reply with exactly DIAGNOSTIC-OK. Do not call tools.";
    const direct = await timeout(
      sandbox.exec(
        "codex exec --json --dangerously-bypass-approvals-and-sandbox -m gpt-6-luna",
        { stdin: prompt }
      ),
      100_000
    );
    if (timedOut) {
      if (closeOnTimeout) await closeOnTimeout;
      console.log(JSON.stringify({ phase: "direct-codex", timedOut: true }));
      process.exitCode = 3;
    } else {
      await privateWrite("direct.stdout", direct.stdout);
      await privateWrite("direct.stderr", direct.stderr);
      console.log(
        JSON.stringify({
          phase: "direct-codex",
          exitCode: direct.exitCode,
          stdoutBytes: Buffer.byteLength(direct.stdout),
          stderrBytes: Buffer.byteLength(direct.stderr),
          stdoutRelevant: relevantLines(direct.stdout),
          stderrRelevant: relevantLines(direct.stderr),
          diagnosticDir,
        })
      );
      if (direct.exitCode === 0) {
        const controller = new AbortController();
        try {
          const result = await timeout(
            sandbox.run({
              agent: codex("gpt-6-luna", { captureSessions: false }),
              prompt:
                "Edit only fixture.txt to contain exactly: smoke-ok. Do not read or change any other file.",
              maxIterations: 1,
              idleTimeoutSeconds: 75,
              completionTimeoutSeconds: 10,
              signal: controller.signal,
              logging: {
                type: "file",
                path: path.join(diagnosticDir, "wrapper.log"),
              },
            }),
            100_000
          );
          if (timedOut) {
            if (closeOnTimeout) await closeOnTimeout;
            console.log(
              JSON.stringify({ phase: "sandcastle-run", timedOut: true })
            );
            process.exitCode = 4;
          } else {
            const fixtureText = await fs.readFile(
              path.join(sandbox.worktreePath, "fixture.txt"),
              "utf8"
            );
            console.log(
              JSON.stringify({
                phase: "sandcastle-run",
                iterationCount: result.iterations.length,
                commitCount: result.commits.length,
                fixtureEditedAsRequested: fixtureText === "smoke-ok",
                diagnosticDir,
              })
            );
            if (fixtureText !== "smoke-ok") process.exitCode = 6;
          }
        } catch (error) {
          const raw = `${String(error?.message ?? "")}\n${error?.stack ?? ""}`;
          await privateWrite("wrapper.error", raw);
          const safe = redact(raw)
            .split("\n")
            .slice(0, 8)
            .join("\n")
            .slice(0, 1200);
          console.log(
            JSON.stringify({
              phase: "sandcastle-run",
              errorName: error?.name ?? "Error",
              error: safe,
            })
          );
          process.exitCode = 5;
        }
      }
    }
  }
} finally {
  if (!timedOut) await sandbox.close();
}
