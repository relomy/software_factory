// Whether Chromium starts in a sandbox, found out before the model runs: launch, render, screenshot, close. The
// deadline is the host's own, outside native exec; the caller closes the sandbox, which kills what a hung probe left.
import type { BrowserTools } from "../browser-tools.ts";
import { errorMessageText } from "../error-output.ts";

const READY = "FACTORY_BROWSER_READY";
const ERROR_LINE_LIMIT = 600;

const PROBE = `try {
  const { chromium } = await import(process.argv[1]);
  const browser = await chromium.launch({ timeout: 30000 });
  try {
    const page = await browser.newPage();
    await page.setContent("<p>ready</p>");
    await page.screenshot();
  } finally {
    await browser.close();
  }
  console.log("${READY}");
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}`;

export type BrowserStartup =
  | { ready: true }
  | { ready: false; error: string; output: string };

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

// The error Playwright raised, and the line of the browser's own log that explains it. Launch command lines run to
// kilobytes and explain nothing.
export function primaryStartupError(output: string) {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.includes("<launching>"));
  const headline = lines.find((line) => /error|browserType\./iu.test(line));
  const cause = lines.find((line) =>
    /FATAL|\[err\]|permission denied|bootstrap_/iu.test(line),
  );
  const primary = [...new Set([headline ?? lines[0], cause])]
    .filter((line) => line !== undefined)
    .map((line) => line.slice(0, ERROR_LINE_LIMIT));
  return primary.join("\n");
}

function failed(error: string, output = error): BrowserStartup {
  return { ready: false, error, output };
}

// What the probe reads of a sandbox: the command's exit code and output.
interface ProbeSandbox {
  exec(
    command: string,
  ): Promise<{ exitCode: number; stdout: string; stderr?: string }>;
}

/** Rejects only when `signal` aborts; every other failure is a result the review carries on from. */
export async function probeBrowserStartup(
  sandbox: ProbeSandbox,
  tools: BrowserTools,
  { timeoutMs, signal }: { timeoutMs: number; signal?: AbortSignal },
): Promise<BrowserStartup> {
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  const interrupted = new Promise<BrowserStartup>((resolve, reject) => {
    timer = setTimeout(
      () =>
        resolve(failed(`Browser startup did not finish within ${timeoutMs}ms`)),
      timeoutMs,
    );
    onAbort = () => reject(signal!.reason as Error);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  const probe = async (): Promise<BrowserStartup> => {
    const result = await sandbox.exec(
      `node --input-type=module -e ${quote(PROBE)} -- ${quote(tools.playwrightModule)}`,
    );
    if (result.exitCode === 0 && result.stdout.includes(READY))
      return { ready: true };
    const output = `${result.stderr ?? ""}\n${result.stdout}`.trim();
    return failed(
      primaryStartupError(output) ||
        `Browser startup exited with code ${result.exitCode} and no output`,
      output,
    );
  };
  const running = probe().catch((error: unknown) =>
    failed(errorMessageText(error)),
  );
  try {
    const startup = await Promise.race([running, interrupted]);
    // An abort also closes the sandbox, which can settle the probe first; the abort still ends the run.
    signal?.throwIfAborted();
    return startup;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
