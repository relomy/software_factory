export class FixturePhaseRunner {
  async run(phase, context) {
    const outcomes = context.task.outcomes;
    if (!outcomes || typeof outcomes !== "object") {
      throw new Error("Fixture task must provide scripted outcomes");
    }

    if (phase === "readiness") return required(outcomes.readiness, phase);
    if (phase === "implementation")
      return required(outcomes.implementation, phase);
    if (phase === "checks") {
      const result = outcomes.checks?.find(
        (item) => item.head === context.head
      );
      if (!result)
        throw new Error(`Fixture has no checks outcome for ${context.head}`);
      return result;
    }
    if (phase === "review") {
      const result = outcomes.reviews?.find(
        (item) => item.reviewedHead === context.head
      );
      if (!result)
        throw new Error(`Fixture has no review outcome for ${context.head}`);
      return result;
    }
    if (phase === "correction") {
      const result = outcomes.corrections?.find(
        (item) => item.fromHead === context.head
      );
      if (!result)
        throw new Error(
          `Fixture has no correction outcome for ${context.head}`
        );
      return result;
    }
    throw new Error(`Unknown task phase: ${phase}`);
  }
}

function required(value, phase) {
  if (!value || typeof value !== "object")
    throw new Error(`Fixture has no ${phase} outcome`);
  return value;
}
