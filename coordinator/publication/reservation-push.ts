// The push of a run's task branch at its starting commit, before any model phase: a plain push with no force and no
// lease, so it creates a missing branch, does nothing at that commit and fast-forwards a branch behind it. It runs no
// hook, and a failure of it or of the read after it leaves GitHub access open. Private to `git-publisher.ts`; the
// run-side rules are in `coordinator/branch-reservation.ts`.

import { hostGit } from "../host-git.ts";
import type { createGuardedGit } from "./guarded-git.ts";

/** What a reservation is asked to push: the task branch, the commit it holds and the run repository to push from. */
export interface ReservationRequest<RunRepository> {
  branch: string;
  startingCommit: string;
  runRepository: RunRepository;
}

export type Reservation =
  | { outcome: "reserved" | "not-reserved" | "not-published" }
  | { outcome: "failed"; error: string };

// Whether `commit` is reachable from the source checkout's `origin/main`: the starting commit is read from local
// `main`, which can hold unpublished commits.
function onOriginMain(sourcePath: string, commit: string) {
  try {
    hostGit(sourcePath, "merge-base", "--is-ancestor", commit, "origin/main");
    return true;
  } catch {
    return false;
  }
}

export async function reservationPush({
  run,
  sourcePath,
  destination,
  home,
  branch,
  startingCommit,
  guarded,
}: {
  run: ReturnType<typeof createGuardedGit>;
  sourcePath: string;
  destination: () => Promise<string>;
  home: string;
  branch: string;
  startingCommit: string;
  /** Whether the run has an access guard, whose closed failure message may be kept. */
  guarded: boolean;
}): Promise<Reservation> {
  if (!onOriginMain(sourcePath, startingCommit))
    return { outcome: "not-published" };
  const ref = `refs/heads/${branch}`;
  let url: string;
  try {
    url = await destination();
  } catch {
    // A destination the publication refuses (credentials in the URL, a run's own repository) ends the run as a failed push does.
    return {
      outcome: "failed",
      error: "git push; the reservation destination is not usable",
    };
  }
  const reservation = { transport: "reservation" } as const;
  try {
    await run(
      [
        "push",
        "--no-verify",
        "--recurse-submodules=no",
        "--porcelain",
        url,
        `${startingCommit}:${ref}`,
      ],
      home,
      reservation,
    );
    return { outcome: "reserved" };
  } catch (pushError) {
    const error =
      guarded && pushError instanceof Error
        ? pushError.message
        : "git push; the reservation push failed";
    try {
      const { stdout } = await run(["ls-remote", url, ref], home, reservation);
      const observed = stdout.trim().split(/\s+/u)[0] || null;
      if (observed === startingCommit) return { outcome: "reserved" };
      if (observed) return { outcome: "not-reserved" };
    } catch {
      // The branch cannot be read: the run ends as it does for an absent branch.
    }
    return { outcome: "failed", error };
  }
}
