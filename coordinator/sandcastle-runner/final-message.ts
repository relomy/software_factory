// The last message a model turn sent, read from the provider's stream. Sandcastle's own `stdout` joins every message
// of a turn, working notes included; a provider reports its final message as a `result` event. Private to
// `agent-turns.ts`.

/** The members of Sandcastle's stream events this reads; a provider's other events pass through untouched. */
interface StreamEvent {
  type: string;
  text?: string;
  result?: string;
}

interface StreamingAgent {
  parseStreamLine: (line: string) => StreamEvent[];
}

/** Records the stream of the agent it is given, and says what the turn's last message was. */
export function finalMessageRecorder() {
  let seen = false;
  let final = "";
  return {
    /** The agent itself, or with `enabled`, a copy that records the stream it parses. */
    record<T extends StreamingAgent>(enabled: boolean, agent: T): T {
      if (!enabled) return agent;
      return {
        ...agent,
        parseStreamLine: (line: string) => {
          const events = agent.parseStreamLine(line);
          for (const event of events) {
            if (event.type === "text") seen = true;
            if (event.type === "result") {
              seen = true;
              final = event.result ?? "";
            }
          }
          return events;
        },
      };
    },
    /** The last message, or `fallback` when no stream event was parsed at all; empty when only working text came. */
    of: (fallback: string) => (seen ? final : fallback),
  };
}
