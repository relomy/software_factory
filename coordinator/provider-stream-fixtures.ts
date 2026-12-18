// The stream lines a provider's agent prints, as runner tests feed them in. Each builder is made from its writer's own
// format, with the source cited beside it (CODING_STANDARDS.md: a reader of another program's format builds its
// fixtures from the writer). A test never writes a provider line by hand; it asks for the event here.
import { allowedModelSelection, DEFAULT_MODELS } from "./model-allowlist.ts";

const line = (event: unknown) => JSON.stringify(event);

// ---- Claude: `claude --print --output-format stream-json` ------------------------------------------------------
// Source: two lines of a real Claude Code 2.1.350 run, shortened to the members that matter, with the members shown
// kept. The `tool_use` and `tool_result` blocks follow the Anthropic Messages API content blocks
// (https://docs.anthropic.com/en/api/messages), which stream-json carries inside `message.content`.

interface ClaudeIds {
  sessionId?: string;
}

// The first line of a run: `system` with subtype `init` and the id of the session a later `--resume` takes.
export function claudeSystemInit(sessionId = "SESSION") {
  return line({ type: "system", subtype: "init", session_id: sessionId });
}

// An assistant message with one text block.
export function claudeAssistantText(
  text: string,
  {
    sessionId = "SESSION",
    model = allowedModelSelection(DEFAULT_MODELS.review).model,
  }: ClaudeIds & { model?: unknown } = {},
) {
  return line({
    type: "assistant",
    message: {
      model,
      id: "msg_1",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text }],
      stop_reason: null,
    },
    parent_tool_use_id: null,
    session_id: sessionId,
    uuid: "UUID",
  });
}

// The final line of a turn: `result` carries the last message's text.
export function claudeResult(
  text: string,
  { sessionId = "SESSION" }: ClaudeIds = {},
) {
  return line({
    type: "result",
    subtype: "success",
    is_error: false,
    num_turns: 8,
    result: text,
    stop_reason: "end_turn",
    session_id: sessionId,
    usage: { input_tokens: 12, output_tokens: 4831 },
    permission_denials: [],
  });
}

// An assistant message that calls a tool (Messages API `tool_use` block).
export function claudeToolUse(
  id: string,
  name: string,
  input: Record<string, unknown> = {},
) {
  return line({
    type: "assistant",
    message: {
      role: "assistant",
      content: [{ type: "tool_use", id, name, input }],
    },
  });
}

// The user message that answers a tool call (Messages API `tool_result` block).
export function claudeToolResult(
  toolUseId: string,
  content: string,
  { isError = false }: { isError?: boolean } = {},
) {
  return line({
    type: "user",
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: toolUseId,
          content,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
  });
}

// A user message in Claude's session file (`~/.claude/projects/**.jsonl`): the task request, as the runner's evidence
// reads it to match a session to its task.
export function claudeSessionUserText(text: string) {
  return line({ type: "user", message: { role: "user", content: text } });
}

// ---- Codex: `codex exec --json` -------------------------------------------------------------------------------
// Source: `codex-rs/exec/src/exec_events.rs` in `openai/codex` at 6b83a14a13122a8b58b475a88ba775d60c9a7cf1.

// `thread.started`: the first event, with the id a later `codex exec resume` takes.
export function codexThreadStarted(threadId: string) {
  return line({ type: "thread.started", thread_id: threadId });
}

// An agent message: an `item.completed` event whose `item` has `id`, `type: "agent_message"` and `text`.
export function codexAgentMessage(text: string, id = "item_0") {
  return line({
    type: "item.completed",
    item: { id, type: "agent_message", text },
  });
}

// `{"type":"error","message":"..."}`, which that file describes as "an unrecoverable error".
export function codexStreamError(message: string) {
  return line({ type: "error", message });
}

// Two shapes of an error event that `exec_events.rs` does not write but Sandcastle's parser reads (`extractErrorMessage`
// in `@ai-hero/sandcastle` 0.18.0, `dist/chunk-JD3BLYJH.js`): `error` as a bare string, and `error.data.message`.
export function codexErrorEventWithBareError(message: string) {
  return line({ type: "error", error: message });
}
export function codexErrorEventWithErrorData(message: string) {
  return line({ type: "error", error: { data: { message } } });
}

// `turn.failed`: a turn that ended with an error, `{"type":"turn.failed","error":{"message":"..."}}`.
export function codexTurnFailed(message: string) {
  return line({ type: "turn.failed", error: { message } });
}
