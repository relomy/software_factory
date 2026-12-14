import { randomUUID } from "node:crypto";
import { createLangfuseObserver } from "../coordinator/observation.mjs";

// Deliberately has no task, repository, model, dotenv reader or arbitrary payload input.
if (process.env.LANGFUSE_ENABLED !== "1") {
  throw new Error("Set LANGFUSE_ENABLED=1 for synthetic verification");
}
const observer = createLangfuseObserver({
  diagnostic: (message) => console.error(message),
});
const end = new Date();
const facts = {
  runId: randomUUID(),
  invocationId: randomUUID(),
  invocationKind: "initial",
  start: new Date(end.getTime() - 2000).toISOString(),
  end: end.toISOString(),
};
observer.attempt({
  ...facts,
  phase: "checks",
  attempt: 1,
  outcome: "failed",
  repair: "not-observed",
});
observer.run({ ...facts, outcome: "checks-failed" });
// A bounded foreground window for this explicit manual sender only.
const window = setTimeout(() => {}, 1900);
try {
  await observer.flush();
} finally {
  clearTimeout(window);
}
console.log(
  "Synthetic delivery attempted; confirm receipt and hierarchy in the UI.",
);
