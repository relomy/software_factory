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

export type BeforeServer = { url: string } | { reason: string };

// The best-effort "before" screenshots (the diff base served beside the head): `undefined` when the review does not
// take them. A base that cannot be served is the harness's to report, not a finding.
function beforeNotice(before: BeforeServer | undefined) {
  if (!before) return "";
  if ("reason" in before)
    return '\n- "Before" screenshots are unavailable in this review because the harness could not serve the diff base. Capture "after" screenshots alone and keep the base out of your findings: the harness reports it.';
  return `
- Best-effort "before" screenshots: the review's diff base is served, fixtures only, bound to loopback, at ${before.url}, beside the head's server (start yours as above). For each changed route that already exists at the base, also capture it there at 390 px wide only, on the same route and in the same state as your "after" screenshot, and save the pair as \`before--<state>--390.png\` and \`after--<state>--390.png\`. A route that is new in this change, or that the base does not serve, gets its "after" screenshot alone; a base page that fails to load is a harness limit, so carry on with "after" and keep it out of your findings. "Before" screenshots share the limit of PNG files, and the coordinator drops them first.`;
}

export const readyGuidance = ({
  visualEvidenceNotice,
  before,
  ...values
}: {
  // The diff base's server, or why there is none; undefined when this review takes no "before" screenshots.
  before: BeforeServer | undefined;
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
    beforeNotice: beforeNotice(before),
    visualEvidenceNotice: visualEvidenceNotice
      ? `${visualEvidenceNotice}\n\n`
      : "",
  });

export const unavailableGuidance = (error: string) =>
  fill("review-browser-unavailable.md", { error });

// The argument follows `{{prTemplate}}` on its line, so it opens its own paragraph and an empty one leaves no trace.
export const noBrowserNotice = async () =>
  `\n${(await fill("implementation-no-browser.md", {})).trimEnd()}`;
