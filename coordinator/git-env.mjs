// Variables that point a git process at a specific repository, index, or
// object store. A git parent (for example a pre-push hook) can export them, and
// a child git would then act on that repository instead of its own cwd.
export const REPOSITORY_ENV_VARS = Object.freeze([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_PREFIX",
  "GIT_CEILING_DIRECTORIES",
]);

// Environment for a git child process, without inherited repository locators.
export function gitChildEnv(env = process.env) {
  const childEnv = { ...env };
  for (const name of Object.keys(childEnv))
    if (REPOSITORY_ENV_VARS.includes(name) || name.startsWith("LANGFUSE_"))
      delete childEnv[name];
  return childEnv;
}

// Test entry points call this so every git child they spawn, directly or
// through the coordinator, resolves its repository from cwd.
export function scrubRepositoryEnv() {
  for (const name of REPOSITORY_ENV_VARS) delete process.env[name];
}
