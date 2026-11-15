// Requested identity is durable policy; a runner (including fixture) is an adapter, not a provider.
export function resolveModelSelection(
  options,
  { saved, recovery = false, historicalSelection = null } = {}
) {
  if (
    options.provider !== undefined &&
    !["codex", "claude"].includes(options.provider)
  )
    throw new Error(`Unknown provider: ${options.provider}`);
  if (options.runner === "fixture") {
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
    for (const key of ["provider", "model"])
      if (options[key] !== undefined && options[key] !== selection[key])
        throw new Error(
          `Conflicting --${key}; saved requested ${key} is ${selection[key]}; start a new run to change selection`
        );
  } else if (
    options.provider !== undefined ||
    (options.model !== undefined && options.model !== saved?.model)
  ) {
    throw new Error(
      "Historical provider/model identity is unknown; CLI overrides cannot establish history; start a new run for model work"
    );
  }
  return selection;
}

export function assertModelSelection(selection) {
  if (
    !selection ||
    !["codex", "claude"].includes(selection.provider) ||
    typeof selection.model !== "string" ||
    !selection.model.trim() ||
    /[\r\n\0]/u.test(selection.model)
  )
    throw new Error(
      "Model work requires reliable provider identity and an explicit --model; start a new run when historical identity is unknown"
    );
}

export function requireCodexSelection(selection) {
  assertModelSelection(selection);
  if (selection.provider !== "codex")
    throw new Error(
      "Claude execution is not available in this Codex runner; no provider fallback; start a new run with an available provider"
    );
}
