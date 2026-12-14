// Machine-readable native test outcomes. Test stdout never becomes a result.
export default async function* mutationReporter(
  events: AsyncIterable<{ type: string; data: unknown }>,
) {
  for await (const event of events) {
    if (event.type === "test:summary") {
      yield JSON.stringify(event.data) + "\n";
    }
  }
}
