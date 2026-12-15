// The model of a new request that names none on the command line (explicit flags win and are resolved by
// `model-selection.ts`): the request issue's provenance footer, checked against the allowlist, otherwise the
// operation's default. Called once per run; recovery reads the saved selection instead.
import {
  ALLOWLIST,
  allowedModelSelection,
  DEFAULT_MODELS,
} from "./model-allowlist.ts";
import { readProvenanceFooter } from "./provenance-footer.ts";

/** A `Model:` entry the request cannot use. The message is closed text, safe to publish on the issue. */
export class ModelRefusal extends Error {
  readonly code = "model-not-allowed";
  readonly stopCode = "refusal";
}

// The only request text a refusal repeats: a bounded, plain `provider/model`.
const QUOTABLE = /^(?=.{1,64}$)[a-z0-9-]+\/[A-Za-z0-9._-]+$/u;

function refusal(reason: string, cause: unknown) {
  const allowed = ALLOWLIST.map((entry) => `\`${entry}\``).join(", ");
  return new ModelRefusal(`${reason}. Allowed entries: ${allowed}.`, { cause });
}

function footerSelection(body: string | null | undefined) {
  let value: string | undefined;
  try {
    value = readProvenanceFooter(body).model;
  } catch (error) {
    // The reader's messages never quote the body.
    throw refusal((error as Error).message, error);
  }
  if (value === undefined) return undefined;
  try {
    return allowedModelSelection(value);
  } catch (error) {
    // The allowlist's error quotes the raw value, so it is not the message here.
    throw refusal(
      QUOTABLE.test(value)
        ? `Model \`${value}\` is not allowed`
        : "The `Model:` value is malformed",
      error,
    );
  }
}

/**
 * Chooses the model and says where it came from. `issueBody` is the request issue's body, passed only once its author is
 * trusted; absent (a review) takes the default. Throws `ModelRefusal` for an unusable entry, and an `Error` when the
 * chosen provider's credential flag is missing.
 */
export function chooseRequestModel(
  credentials: { codexHome?: string; claudeTokenFile?: string },
  operation: keyof typeof DEFAULT_MODELS,
  issueBody?: string | null,
) {
  const requested = footerSelection(issueBody);
  const modelSelection =
    requested ?? allowedModelSelection(DEFAULT_MODELS[operation]);
  const modelSelectionSource = requested
    ? "request footer"
    : `default for ${operation}`;
  const { provider, model } = modelSelection;
  const [credential, flag] =
    provider === "codex"
      ? [credentials.codexHome, "--codex-home"]
      : [credentials.claudeTokenFile, "--claude-token-file"];
  if (credential === undefined)
    throw new Error(
      `The ${provider} model ${model} (${modelSelectionSource}) requires ${flag}`,
    );
  return { modelSelection, modelSelectionSource };
}
