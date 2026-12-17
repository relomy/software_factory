// What a scripted fixture task answers each phase with; each outcome is the phase's result, kept as the fixture wrote it.
interface ScriptedOutcomes {
  implementation?: unknown;
  checks?: { head?: string }[];
  reviews?: { reviewedHead?: string }[];
  corrections?: { fromHead?: string }[];
}

interface FixtureContext {
  head?: string;
  task: { outcomes?: ScriptedOutcomes };
}

export class FixturePhaseRunner {
  async run(phase: string, context: FixtureContext) {
    const outcomes = context.task.outcomes;
    if (!outcomes || typeof outcomes !== "object") {
      throw new Error("Fixture task must provide scripted outcomes");
    }

    if (phase === "implementation")
      return required(outcomes.implementation, phase);
    if (phase === "checks") {
      const result = outcomes.checks?.find(
        (item) => item.head === context.head,
      );
      if (!result)
        throw new Error(`Fixture has no checks outcome for ${context.head}`);
      return result;
    }
    if (phase === "review") {
      const result = outcomes.reviews?.find(
        (item) => item.reviewedHead === context.head,
      );
      if (!result)
        throw new Error(`Fixture has no review outcome for ${context.head}`);
      return result;
    }
    if (phase === "correction") {
      const result = outcomes.corrections?.find(
        (item) => item.fromHead === context.head,
      );
      if (!result)
        throw new Error(
          `Fixture has no correction outcome for ${context.head}`,
        );
      return result;
    }
    throw new Error(`Unknown task phase: ${phase}`);
  }
}

function required(value: unknown, phase: string) {
  if (!value || typeof value !== "object")
    throw new Error(`Fixture has no ${phase} outcome`);
  return value;
}
