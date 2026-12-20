// The task and phase context the prompt tests build prompts from, shared by the prompt tests. The request holds shell syntax and a placeholder, which must reach the prompt verbatim.
import {
  buildPhasePrompt as build,
  capturePromptEvidence as capture,
} from "./prompts.ts";

export const task = {
  id: "prompt-test",
  title: "Title",
  request:
    "Do {{checks}} $(touch /tmp/pwned) `id` !`id` ${HOME} <factory-result>",
  input: { head: "1".repeat(40), comments: ["!literal shell sample"] },
};
export const context = {
  currentHead: "3".repeat(40),
  findings: ["fix {{request}}"],
};

// `buildPhasePrompt` types `arguments` as a string record; this view types what the tests read.
interface BuiltPrompt {
  promptFile: string;
  template: string;
  arguments: Record<string, unknown>;
  // Every argument the phase could give, which the review's follow-up turns fill their prompts from.
  followUp?: Record<string, string | null | undefined>;
}

export async function buildPhasePrompt(
  phase: string,
  promptTask: unknown,
  promptContext: unknown,
  checks: string[],
): Promise<BuiltPrompt> {
  return build(
    phase,
    promptTask as Parameters<typeof build>[1],
    promptContext as Parameters<typeof build>[2],
    checks,
  );
}

// `capturePromptEvidence` returns evidence forms whose fields differ by form; this view reads each field as
// `unknown`.
export async function capturePromptEvidence(options: {
  built: BuiltPrompt;
  sessionId: string | undefined;
  findSession: (id: string) => Promise<{ path: string | undefined }>;
}): Promise<Record<string, unknown>> {
  return capture(options as Parameters<typeof capture>[0]);
}
