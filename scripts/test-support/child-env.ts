// The environment for a runner a test spawns: a copy without the outer
// runner's test context, the skip listing and the suite timeout override CI
// sets, none of which a nested run may inherit. Optionally drops NODE_OPTIONS
// so the nested runner supplies its own.
export function childEnv(
  env: NodeJS.ProcessEnv = process.env,
  { dropNodeOptions = false }: { dropNodeOptions?: boolean } = {},
): NodeJS.ProcessEnv {
  const copy = { ...env };
  delete copy.NODE_TEST_CONTEXT;
  delete copy.FACTORY_LIST_SKIPS;
  delete copy.FACTORY_UNIT_SUITE_TIMEOUT_MS;
  if (dropNodeOptions) delete copy.NODE_OPTIONS;
  return copy;
}
