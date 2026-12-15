// The browser text an opted-in run adds to a phase prompt: the review's `{{browserValidation}}` argument and the
// implementation's `{{noBrowserNotice}}`. Sandcastle substitutes a prompt argument once, so these templates are
// filled here.
import { readFile } from "node:fs/promises";
import { CAPTURE_WIDTHS } from "./visual-evidence.ts";

async function fill(name: string, values: Record<string, string>) {
  const template = await readFile(
    new URL(`../prompts/${name}`, import.meta.url),
    "utf8",
  );
  return template.replace(/\{\{(\w+)\}\}/gu, (_, key: string) => {
    const value = values[key];
    if (value === undefined)
      throw new Error(`${name} references unknown value ${key}`);
    return value;
  });
}

export const readyGuidance = ({
  visualEvidenceNotice,
  ...values
}: {
  // Set when the change under review requires screenshots (visual-evidence.ts).
  visualEvidenceNotice: string | undefined;
  playwrightVersion: string;
  playwrightModule: string;
  fixture: string;
  serverCommand: string;
  screenshotDirectory: string;
  maxScreenshots: string;
  maxScreenshotMegabytes: string;
}) =>
  fill("review-browser.md", {
    ...values,
    captureWidths: CAPTURE_WIDTHS,
    visualEvidenceNotice: visualEvidenceNotice
      ? `${visualEvidenceNotice}\n\n`
      : "",
  });

export const unavailableGuidance = (error: string) =>
  fill("review-browser-unavailable.md", { error });

// The argument follows `{{prTemplate}}` on its line, so it opens its own paragraph and an empty one leaves no trace.
export const noBrowserNotice = async () =>
  `\n${(await fill("implementation-no-browser.md", {})).trimEnd()}`;
