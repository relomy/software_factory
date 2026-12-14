// Rollout records shared by the Codex action tests. Not a test file.
export const start = "2026-11-20T12:00:00.000Z";
export const end = "2026-11-20T12:00:01.000Z";
export const call = {
  type: "custom_tool_call",
  name: "exec",
  call_id: "private-call-id",
  input: 'await tools.exec_command({cmd:"sh ./acceptance-check.sh"})',
};
export const completed = {
  type: "item_completed",
  item: {
    type: "CommandExecution",
    source: "unified_exec_startup",
    command: ["/bin/zsh", "-lc", "sh ./acceptance-check.sh"],
    status: "completed",
    exit_code: 0,
    aggregated_output: "private-marker",
  },
};
export const output = {
  type: "custom_tool_call_output",
  call_id: call.call_id,
  output: [{ type: "input_text", text: "private-marker" }],
};
export const record = (
  payload: Record<string, unknown>,
  ms: number,
  type = "response_item",
) => ({
  timestamp: new Date(Date.parse(start) + ms).toISOString(),
  type,
  payload,
});
export const withItem = (changes: Record<string, unknown>) => ({
  ...completed,
  item: { ...completed.item, ...changes },
});
// A call, its completion and its output, as one verified command.
export const exchange = (
  id: string,
  command: string,
  at: number,
  item: Record<string, unknown> = {},
) => [
  record(
    {
      ...call,
      call_id: id,
      input: `tools.exec_command({cmd:${JSON.stringify(command)}})`,
    },
    at,
  ),
  record(
    withItem({ command: ["/bin/zsh", "-lc", command], ...item }),
    at + 1,
    "event_msg",
  ),
  record({ ...output, call_id: id }, at + 2),
];
