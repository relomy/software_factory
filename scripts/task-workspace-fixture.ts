// The task-workspace supervisor script, and the test wrapper for tests that read process state with /bin/ps.
// Shared by the prepare-product-ci and task-workspace tests.
import { test } from "node:test";
import { resolve } from "node:path";
import { psAvailable } from "../coordinator/test-capabilities.ts";

export const runner = resolve("scripts/task-workspace.mjs");

// The workspace supervisor reads process state with /bin/ps, which a Seatbelt
// profile can deny; skip only when that exec is genuinely refused.
export const psTest = (name: string, fn: () => void | Promise<void>) =>
  test(name, { skip: !psAvailable() && "/bin/ps execution unavailable" }, fn);
