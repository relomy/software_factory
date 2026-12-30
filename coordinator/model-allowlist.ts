// Which models request text may choose, and each operation's default. Entries are exact pinned `provider/model`
// strings with no aliases, and the list changes only by reviewed commit: it limits what a request can spend.
export const ALLOWLIST = [
  "codex/gpt-6-luna",
  "codex/gpt-6.1-terra",
  "claude/claude-sonnet-5-5",
  "claude/claude-sonnet-5-6",
] as const satisfies readonly `${"codex" | "claude"}/${string}`[];

export const DEFAULT_MODELS: Readonly<
  Record<
    "implement" | "explore" | "review" | "update-branch",
    (typeof ALLOWLIST)[number]
  >
> = {
  implement: "claude/claude-sonnet-5-6",
  explore: "claude/claude-sonnet-5-6",
  review: "claude/claude-sonnet-5-6",
  "update-branch": "claude/claude-sonnet-5-6",
};

export function allowedModelSelection(value: string): {
  provider: "codex" | "claude";
  model: string;
} {
  if (!(ALLOWLIST as readonly string[]).includes(value))
    // JSON.stringify keeps stray whitespace visible.
    throw new Error(
      `Model ${JSON.stringify(value)} is not allowed; allowed entries: ${ALLOWLIST.join(", ")}`,
    );
  const slash = value.indexOf("/");
  // Safe: every allowlisted entry satisfies `${"codex" | "claude"}/${string}` above.
  const provider = value.slice(0, slash) as "codex" | "claude";
  return { provider, model: value.slice(slash + 1) };
}
