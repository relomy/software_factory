// The environment for a runner a test spawns: a copy without the outer
// runner's test context, the skip and file-time listings and the suite timeout
// override CI sets, none of which a nested run may inherit. Optionally drops
// NODE_OPTIONS so the nested runner supplies its own. It keeps the unit runner's
// run marker, even when `env` was built without it, so a detached child spawned
// with this environment is still found by the end-of-run sweep.
export function childEnv(
  env: NodeJS.ProcessEnv = process.env,
  { dropNodeOptions = false }: { dropNodeOptions?: boolean } = {},
): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.NODE_TEST_CONTEXT;
  delete copy.FACTORY_LIST_SKIPS;
  delete copy.FACTORY_LIST_FILE_TIMES;
  delete copy.FACTORY_UNIT_SUITE_TIMEOUT_MS;
  const marker = process.env.FACTORY_UNIT_RUN_ROOT;
  if (marker !== undefined && copy.FACTORY_UNIT_RUN_ROOT === undefined)
    copy.FACTORY_UNIT_RUN_ROOT = marker;
  if (dropNodeOptions) delete copy.NODE_OPTIONS;
  return copy;
}
