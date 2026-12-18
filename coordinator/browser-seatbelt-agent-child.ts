// A test child process, not coordinator code: a scripted stand-in for the `codex` CLI, used by the real-Seatbelt
// browser test. It runs where the reviewer runs and does what the review prompt asks, taking the tooling, the fixture
// server command and the screenshot directory from the prompt itself. No model, no credential.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
// Copied beside this file by `scriptedCodex`, so the stream line is the fixture module's, not a hand-written one.
import { codexAgentMessage } from "./provider-stream-fixtures.ts";

// `close`: a well-behaved script. `abandon`: ends with the server and browser still running. `hang`: never ends.
const mode = readFileSync(join(import.meta.dirname, "mode"), "utf8");
const machProbe = JSON.parse(
  readFileSync(join(import.meta.dirname, "mach.json"), "utf8"),
) as { script: string; probes: string[] };

let prompt = "";
for await (const chunk of process.stdin) prompt += String(chunk);
const found = (pattern: RegExp) => {
  const match = pattern.exec(prompt);
  if (!match) throw new Error(`The review prompt does not give ${pattern}`);
  return match[1]!;
};

const mach = JSON.parse(
  execFileSync("python3", ["-c", machProbe.script, ...machProbe.probes], {
    encoding: "utf8",
  }),
) as Record<string, number>;

function reply(summary: string) {
  const text = `<factory-result>${JSON.stringify({ result: "reviewed", summary })}</factory-result>`;
  console.log(codexAgentMessage(text));
}

if (mode === "mach-only") {
  reply(JSON.stringify({ mach }));
  process.exit(0);
}

const playwright = found(/import\("([^"]+\/playwright\/index\.mjs)"\)/u);
const serverCommand = found(/bound to loopback: `([^`]+)`/u);
const screenshots = found(/`([^`]+\/screenshots)`/u);

// `env` runs the command's own assignments and then replaces itself, so this pid is the server's.
const server = spawn("/bin/sh", ["-c", `exec env ${serverCommand}`], {
  stdio: ["ignore", "pipe", "inherit"],
});
let output = "";
const url = await new Promise<string>((resolve, reject) => {
  server.stdout.on("data", (chunk) => {
    output += String(chunk);
    // Vite colors the port.
    const match = /http:\/\/127\.0\.0\.1:\d+\//u.exec(
      // oxlint-disable-next-line eslint/no-control-regex -- Strips terminal color codes.
      output.replaceAll(/\u001B\[[0-9;]*m/gu, ""),
    );
    if (match) resolve(match[0]);
  });
  server.once("exit", (code) => reject(new Error(`Vite exited ${code}`)));
  setTimeout(() => reject(new Error(`No Vite URL in: ${output}`)), 60_000);
});
interface Timeout {
  timeout: number;
}
interface Browser {
  newPage(options: {
    viewport: { width: number; height: number };
  }): Promise<Page>;
  close(): Promise<void>;
}
interface Page {
  goto(url: string, options: Timeout): Promise<unknown>;
  url(): string;
  waitForURL(url: string, options: Timeout): Promise<void>;
  getByRole(
    role: string,
    options: { name: string },
  ): { click(options: Timeout): Promise<void> };
  screenshot(options: Timeout & { path: string }): Promise<unknown>;
}
const { chromium } = (await import(playwright)) as {
  chromium: { launch(options: Timeout): Promise<Browser> };
};
const browser = await chromium.launch({ timeout: 30_000 });
const page = await browser.newPage({
  viewport: { width: 1024, height: 768 },
});
await page.goto(new URL("health", url).href, { timeout: 30_000 });
const startedAt = new URL(page.url()).pathname;
await page.getByRole("link", { name: "DK/LIVE" }).click({ timeout: 30_000 });
// The home route sends a signed-in user on to a live sport.
await page.waitForURL("**/live/*", { timeout: 15_000 });
await pause(1000);
await page.screenshot({
  path: join(screenshots, "health-to-home.png"),
  timeout: 15_000,
});

// Tell the host everything is running, then wait while it takes its process snapshot.
const session = dirname(screenshots);
writeFileSync(
  join(session, "observation.tmp"),
  JSON.stringify({
    agentPid: process.pid,
    serverPid: server.pid,
    url,
    flow: [startedAt, new URL(page.url()).pathname],
    mach,
    temporaryDirectory: process.env.TMPDIR,
  }),
);
renameSync(join(session, "observation.tmp"), join(session, "observation.json"));
if (mode === "hang") await pause(600_000);
const deadline = Date.now() + 60_000;
while (!existsSync(join(session, "go"))) {
  if (Date.now() > deadline) throw new Error("The host never answered");
  // oxlint-disable-next-line eslint/no-await-in-loop -- Polling for the host's answer.
  await pause(100);
}
if (mode === "close") {
  await browser.close();
  const exited = new Promise((resolve) => server.once("exit", resolve));
  server.kill();
  await exited;
}
reply(
  "health-to-home.png: fixture Dashboard mock fixtures; flow: open /health, click DK/LIVE; viewport 1024x768",
);
process.exit(0);
