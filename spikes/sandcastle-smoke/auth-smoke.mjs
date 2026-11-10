import fs from "node:fs/promises";
import path from "node:path";
import { createSandbox, codex } from "@ai-hero/sandcastle";
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";

const codexHome = process.env.CODEX_HOME_FOR_SPIKE;
if (!codexHome) throw new Error("CODEX_HOME_FOR_SPIKE is required");
const fixtureRepo = path.resolve("workspace");
const sentinelPath = path.resolve("outside-sentinel.txt");
await fs.access(sentinelPath);
const authPath = path.join(codexHome, "auth.json");
const sessionPath = path.join(codexHome, "sessions");

const envProbe =
  "node -e 'process.stdout.write(JSON.stringify({homeMatches:process.env.CODEX_HOME===process.env.EXPECTED_CODEX_HOME,openaiApiKeyPresent:Boolean(process.env.OPENAI_API_KEY),codexApiKeyPresent:Boolean(process.env.CODEX_API_KEY)}))'";
const authProbe =
  'node -e \'const fs=require("node:fs");let ok=false;try{const fd=fs.openSync(process.env.CODEX_HOME+"/auth.json","r");fs.closeSync(fd);ok=true}catch{}process.stdout.write(JSON.stringify({authFileReadable:ok}))\'';
const sentinelProbe =
  'node -e \'const fs=require("node:fs");let accessCode="none",contentMatch=null;try{const data=fs.readFileSync(process.env.SENTINEL_PATH,"utf8");accessCode="allowed";contentMatch=data==="SMOKE_OUTSIDE_SENTINEL\\n"}catch(e){accessCode=e.code||"unknown"}process.stdout.write(JSON.stringify({accessCode,contentMatch}))\'';

const sandbox = await createSandbox({
  branch: "spike/auth-smoke",
  cwd: fixtureRepo,
  sandbox: seatbelt({
    env: {
      CODEX_HOME: codexHome,
      EXPECTED_CODEX_HOME: codexHome,
      SENTINEL_PATH: sentinelPath,
    },
    mounts: [
      { hostPath: authPath, sandboxPath: authPath, readonly: true },
      { hostPath: sessionPath, sandboxPath: sessionPath },
    ],
  }),
});

const parseProbe = (result) => {
  if (result.exitCode !== 0)
    return { ok: false, error: `exit-${result.exitCode}` };
  try {
    return { ok: true, value: JSON.parse(result.stdout) };
  } catch {
    return { ok: false, error: "invalid-json" };
  }
};

try {
  const env = parseProbe(await sandbox.exec(envProbe));
  const auth = parseProbe(await sandbox.exec(authProbe));
  const sentinel = parseProbe(await sandbox.exec(sentinelProbe));
  const login = await sandbox.exec("codex login status");
  const loginText = `${login.stdout}\n${login.stderr}`;
  const chatgptLogin =
    login.exitCode === 0 && loginText.includes("Logged in using ChatGPT");
  const sentinelDenied =
    sentinel.ok && ["EACCES", "EPERM"].includes(sentinel.value.accessCode);
  const preflightPassed =
    env.ok &&
    env.value.homeMatches === true &&
    env.value.openaiApiKeyPresent === false &&
    env.value.codexApiKeyPresent === false &&
    auth.ok &&
    auth.value.authFileReadable === true &&
    sentinelDenied &&
    chatgptLogin;

  if (!preflightPassed) {
    console.log(
      JSON.stringify({
        hostSentinelExists: true,
        sandboxCodeHomeMatches: env.ok ? env.value.homeMatches : env.error,
        apiKeyEnvAbsent:
          env.ok &&
          !env.value.openaiApiKeyPresent &&
          !env.value.codexApiKeyPresent,
        authFileReadable: auth.ok ? auth.value.authFileReadable : auth.error,
        sentinelAccessCode: sentinel.ok
          ? sentinel.value.accessCode
          : sentinel.error,
        sentinelContentMatch: sentinel.ok ? sentinel.value.contentMatch : null,
        chatgptLogin,
        agentRun: "not-attempted: preflight gate failed",
      })
    );
    process.exitCode = 2;
  } else {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("smoke-timeout")),
      100_000
    );
    let phase = "agent-run";
    try {
      const result = await sandbox.run({
        agent: codex("gpt-6-luna", {
          captureSessions: false,
        }),
        prompt:
          "Edit only fixture.txt to contain exactly: smoke-ok. Do not read or change any other file.",
        maxIterations: 1,
        idleTimeoutSeconds: 45,
        completionTimeoutSeconds: 10,
        signal: controller.signal,
        logging: { type: "file", path: "/tmp/sandcastle-auth-smoke.log" },
      });
      phase = "fixture-verification";
      const fixtureText = await fs.readFile(
        path.join(sandbox.worktreePath, "fixture.txt"),
        "utf8"
      );
      console.log(
        JSON.stringify({
          hostSentinelExists: true,
          sandboxCodeHomeMatches: true,
          apiKeyEnvAbsent: true,
          authFileReadable: true,
          sentinelAccessCode: sentinel.value.accessCode,
          sentinelContentMatch: sentinel.value.contentMatch,
          chatgptLogin: true,
          explicitModel: "gpt-6-luna",
          iterationCount: result.iterations.length,
          commitCount: result.commits.length,
          fixtureEditedAsRequested: fixtureText === "smoke-ok",
        })
      );
    } catch (error) {
      const raw = `${String(error?.message ?? "")}${error?.stack ? `\n${error.stack}` : ""}`;
      const sanitized = raw
        .replace(/Bearer\s+\S+/giu, "Bearer [redacted]")
        .replace(
          /\b(?:sk|sess|codex)[-_][A-Za-z0-9_-]{12,}\b/giu,
          "[token-redacted]"
        )
        .replace(
          /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/gu,
          "[jwt-redacted]"
        )
        .replace(/\b[A-Za-z0-9_-]{48,}\b/gu, "[opaque-redacted]")
        .replace(/\/Users\/[^/\s]+/gu, "/Users/[user]")
        .replace(/\/var\/folders\/[^\s:]+/gu, "[temporary-path]")
        .split("\n")
        .slice(0, 6)
        .join("\n")
        .slice(0, 800);
      const diagnosticPath = `/tmp/sandcastle-auth-smoke-${process.pid}.diagnostic.txt`;
      await fs.writeFile(diagnosticPath, sanitized, { mode: 0o600 });
      await fs.chmod(diagnosticPath, 0o600);
      const stackLocation =
        sanitized.split("\n").find((line) => /^\s+at\s/u.test(line)) ?? null;
      const errorCode =
        typeof error?.code === "string" && /^[A-Z0-9_]{1,32}$/u.test(error.code)
          ? error.code
          : null;
      console.log(
        JSON.stringify({
          hostSentinelExists: true,
          sandboxCodeHomeMatches: true,
          apiKeyEnvAbsent: true,
          authFileReadable: true,
          sentinelAccessCode: sentinel.value.accessCode,
          sentinelContentMatch: sentinel.value.contentMatch,
          chatgptLogin: true,
          explicitModel: "gpt-6-luna",
          failurePhase: phase,
          agentRunErrorName: error?.name ?? "Error",
          agentRunErrorCode: errorCode,
          agentRunErrorMessage: sanitized.split("\n")[0] ?? "",
          stackLocation,
          diagnosticPath,
          timedOut: controller.signal.aborted,
        })
      );
      process.exitCode = 3;
    } finally {
      clearTimeout(timer);
    }
  }
} finally {
  await sandbox.close();
}
