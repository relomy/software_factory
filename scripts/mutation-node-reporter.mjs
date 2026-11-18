// Machine-readable native test outcomes. Test stdout never becomes a result.
export default async function* mutationReporter(events) {
  for await (const event of events) {
    if (event.type === "test:summary") {
      yield JSON.stringify(event.data) + "\n";
    }
  }
}
