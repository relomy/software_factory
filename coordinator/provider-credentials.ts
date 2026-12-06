// Provider credential checks: refuses ambient API routes and reads the operator's Claude subscription token.
import { constants } from "node:fs";
import { lstat, open, readFile, realpath, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { containsPath } from "./run-repository.ts";

export const DISALLOWED_PROVIDER_ENV = [
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "AZURE_OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_API_BASE",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_CUSTOM_HEADERS",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_CODE_TMPDIR",
  "CLAUDE_CODE_ENABLE_SUBPROCESS_ENV_SCRUB",
];

export async function assertNoApiKeysInSandcastleEnv(
  repositoryPath: string
): Promise<void> {
  const envFile = join(repositoryPath, ".sandcastle", ".env");
  let contents: string;
  try {
    contents = await readFile(envFile, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  const keys = new Set(
    [
      ...contents.matchAll(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gmu),
    ].map((match) => match[1])
  );
  const configured = DISALLOWED_PROVIDER_ENV.filter((name) => keys.has(name));
  if (configured.length > 0) {
    throw new Error(
      `Remove provider credentials/overrides from .sandcastle/.env before running: ${configured.join(", ")}`
    );
  }
}

export interface ReadClaudeTokenOptions {
  claudeTokenFile?: string;
  sourceRepositoryPath?: string;
  runRepositorySourcePath?: string;
  runtimeDirectory?: string;
  cacheDirectory?: string;
  diagnosticsDirectory?: string;
  validateOnly?: boolean;
}

export async function readClaudeToken({
  claudeTokenFile,
  sourceRepositoryPath,
  runRepositorySourcePath,
  runtimeDirectory,
  cacheDirectory,
  diagnosticsDirectory,
  validateOnly = false,
}: ReadClaudeTokenOptions = {}): Promise<string | undefined> {
  if (!claudeTokenFile)
    throw new Error(
      "Claude requires --claude-token-file pointing to privately provisioned subscription setup-token; no API fallback"
    );
  const path = await realpath(claudeTokenFile);
  const entry = await lstat(claudeTokenFile);
  const parent = await stat(dirname(path));
  if (
    !entry.isFile() ||
    entry.isSymbolicLink() ||
    parent.mode & 0o077 ||
    (process.getuid && parent.uid !== process.getuid())
  )
    throw new Error(
      "Claude subscription token file and parent must be owner-only and operator-owned; symlinks are refused"
    );
  for (const root of [
    "/tmp",
    "/var/tmp",
    sourceRepositoryPath,
    runRepositorySourcePath,
    runtimeDirectory,
    cacheDirectory,
    diagnosticsDirectory,
  ].filter(Boolean) as string[]) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sandbox commands and diagnostic writes ordered within the shared execution.
    if (containsPath(await realpathOrOriginal(root), path))
      throw new Error(
        "Claude subscription token must be outside repositories, host temporary directories and sandbox/evidence storage"
      );
  }
  const file = await open(
    claudeTokenFile,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.mode & 0o077 ||
      (process.getuid && info.uid !== process.getuid())
    )
      throw new Error(
        "Claude subscription token file and parent must be owner-only and operator-owned; symlinks are refused"
      );
    if (validateOnly) return;
    const token = (await file.readFile("utf8")).trim();
    if (!token || /\s|\0/u.test(token))
      throw new Error(
        "Claude subscription token file must contain one nonblank token"
      );
    return token;
  } finally {
    await file.close();
  }
}

export async function realpathOrOriginal(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return path;
    throw error;
  }
}
