// The pauses between attempts of an unattended GitHub call that failed in a way that may pass on its own (#972, #1239).
// Shared by the `gh` retry (`writer-session/github-retry.ts`) and the `git ls-remote` retry (`publication/guarded-git.ts`).
import { setTimeout as pause } from "node:timers/promises";

/** Waits `ms` before the next attempt; injected so tests do not sleep. */
export type Wait = (ms: number, signal?: AbortSignal) => Promise<unknown>;

// The pause before each retry: two retries, so at most three attempts and four seconds of waiting per call.
export const RETRY_DELAYS_MS = [1_000, 3_000];

/** The real wait between attempts. */
export const pauseBetweenAttempts: Wait = (ms, signal) =>
  pause(ms, undefined, { signal });
