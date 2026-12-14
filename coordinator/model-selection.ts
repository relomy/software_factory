// Requested identity is durable policy; a runner (including fixture) is an adapter, not a provider.

// A requested or saved selection, before assertModelSelection checks it.
interface Selection {
  provider?: string;
  model?: string | null;
}

// The flags a selection is resolved from.
interface SelectionOptions extends Selection {
  runner?: string;
  claudeTokenFile?: string;
  codexHome?: string;
}

export function resolveModelSelection(
  options: SelectionOptions,
  {
    saved,
    recovery = false,
    historicalSelection = null,
  }: {
    saved?: Selection & { modelSelection?: Selection | null };
    recovery?: boolean;
    historicalSelection?: Selection | null;
  } = {},
) {
  if (
    options.provider !== undefined &&
    !["codex", "claude"].includes(options.provider)
  )
    throw new Error(`Unknown provider: ${options.provider}`);
  if (options.runner === "fixture") {
    if (options.claudeTokenFile !== undefined)
      throw new Error(
        "--claude-token-file requires the sandcastle runner and claude provider",
      );
    if (options.provider !== undefined)
      throw new Error("--provider requires the sandcastle runner");
    return null;
  }
  if (options.runner !== "sandcastle")
    throw new Error(`Unknown runner: ${options.runner}`);
  const selection = recovery
    ? (saved?.modelSelection ??
      (saved?.provider
        ? { provider: saved.provider, model: saved.model }
        : historicalSelection))
    : {
        provider: options.provider ?? "codex",
        model: options.model,
      };
  if (selection) {
    assertModelSelection(selection);
    // An unused credential flag is refused only beside an explicit --provider: the factory workflow passes both,
    // whatever the request's model turns out to be.
    if (options.provider !== undefined) {
      if (
        options.claudeTokenFile !== undefined &&
        selection.provider !== "claude"
      )
        throw new Error("--claude-token-file requires the claude provider");
      if (options.codexHome !== undefined && selection.provider !== "codex")
        throw new Error("--codex-home requires the codex provider");
    }
    for (const key of ["provider", "model"] as const)
      if (options[key] !== undefined && options[key] !== selection[key])
        throw new Error(
          `Conflicting --${key}; saved requested ${key} is ${selection[key]}; start a new run to change selection`,
        );
  } else if (
    options.provider !== undefined ||
    (options.model !== undefined && options.model !== saved?.model)
  ) {
    throw new Error(
      "Historical provider/model identity is unknown; CLI overrides cannot establish history; start a new run for model work",
    );
  }
  return selection;
}

/** Whether the command line names the model, which then wins over any request footer or default. */
export function namesModel(options: Selection): boolean {
  return options.provider !== undefined || options.model != null;
}

/** The options a run holds once its model is settled: the selection and only its provider's credential. */
export function selectedModelOptions(
  options: { codexHome?: string; claudeTokenFile?: string },
  selection: { provider: string; model: string },
) {
  const codex = selection.provider === "codex";
  return {
    model: selection.model,
    codexHome: codex ? options.codexHome : undefined,
    claudeTokenFile: codex ? undefined : options.claudeTokenFile,
  };
}

export function assertModelSelection(
  selection: Selection | null | undefined,
): asserts selection is { provider: string; model: string } {
  if (
    !selection ||
    !["codex", "claude"].includes(selection.provider as string) ||
    typeof selection.model !== "string" ||
    !selection.model.trim() ||
    /[\r\n\0]/u.test(selection.model)
  )
    throw new Error(
      "Model work requires reliable provider identity and an explicit --model; start a new run when historical identity is unknown",
    );
}
