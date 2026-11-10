// Imported first by test files that spawn git. Runs once per test process, so
// fixture repositories resolve from their own cwd even when the test runner was
// started by a git hook that exported repository-locating variables.
import { scrubRepositoryEnv } from "./git-env.mjs";

scrubRepositoryEnv();
