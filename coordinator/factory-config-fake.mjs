// In-memory `readFileAtCommit` for tests and fixtures: `files` maps commit -> { path: contents }.
// A commit or path that is not listed has no such file (undefined), as with the git adapter.
export function memoryFileReader(files) {
  return async ({ commit, path }) => files[commit]?.[path];
}
