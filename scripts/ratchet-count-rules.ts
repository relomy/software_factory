// Count-valued Ratchet rules, when a real lint rule needs a per-file measure.
// The generic comparison mechanism is exercised with injected rules in ratchet-count.test.ts.
import type { CountRule } from "./ratchet.ts";

export const countRules: Record<string, CountRule> = {};
