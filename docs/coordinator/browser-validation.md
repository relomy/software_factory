# Browser validation

A review of an allowlisted repository can drive headless Chromium against the head under review. This covers a standalone pull request review (`review --pr`, or `run --review-pr`) and the review inside an implementation run (`run --issue` or `run --task`), whose head is the one that passed checks, after any correction. Each review attempt gets its own review sandbox and screenshot directory and is told to start a fresh fixture server. Explore and a publication recovery, which only runs checks, have no review and never opt in. The decision and its limits are in [ADR 0014](../adr/0014-native-mach-grant-on-sandcastle-0-18.md).

The implementation phase has no browser. For an allowlisted repository its prompt says so (`coordinator/prompts/implementation-no-browser.md`) and, where the change touches UI and the repository's rules ask for screenshots, has the pull request text say `Screenshots: pending review (implementation has no browser)`. The coordinator replaces that line with the review's screenshots (see [Publication](#publication-to-the-pull-request)). For a change that touches no UI, the prompt has `prEvidence` state that no UI changed. The prompt also asks the implementation to add or adjust the repository's fixture data for every UI state it changes; the fallback is an isolated render on a dev harness route, and the feature change adds fixture data and a render to the fixture and harness the repository already has.

## Opt-in

The allowlist is coordinator code, `coordinator/browser-review-runner/browser-targets.ts`, keyed by the GitHub slug of the `--repo` checkout's `origin`. It includes `relomy/dk_dashboard`, `relomy/factory_ops` and `relomy/FantasyFootballTracker`. Nothing is read from the repository under review: `.factory.json` has no field for it, so a head cannot grant itself the browser. Adding a target is a reviewed coordinator change that names how to serve that repository from fixtures only.

FantasyFootballTracker starts with `npm --prefix web run dev:mock -- --host 127.0.0.1`. Vite serves the synthetic API fixtures from the web checkout. Changes to the web source, public assets, HTML entry point, Vite configuration or mock environment require screenshots.

If the installed Sandcastle lacks the native `machServices` option, an opted-in run stops before its first phase, an implementation run before implementation, with an error that says to run `npm run setup` ([ADR 0014](../adr/0014-native-mach-grant-on-sandcastle-0-18.md)). It stops there too when the browser tooling is not [provisioned](#provisioning).

## Provisioning

Once per factory host and pinned version, from a coordinator checkout set up with `npm run setup`:

```sh
node coordinator/browser-tools.ts
```

It installs the Playwright pinned in `coordinator/browser-tools/package.json` and its lockfile, with the matching headless Chromium, into `~/.local/share/software-factory/browser-tools/playwright-<version>`. The directory appears only when both downloads succeeded, and a second run does nothing. It is outside every state directory, and reviews mount it read-only. The review sandbox itself downloads nothing. When the lockfile (`pnpm-lock.yaml` or `package-lock.json`) of the task worktree under review, not the source checkout, resolves a `playwright` that the repository's root package depends on directly, at a version other than the pin, the host installs that version's headless Chromium next to the pin's in the same shared `browsers` directory, at the start of the first review of that version (`pnpm install` and a Chromium download, once: a `.repository-chromium-<version>` marker in the pin's directory records it). Every `playwright install` the factory runs, for the pin and for a repository's version, sets `PLAYWRIGHT_SKIP_BROWSER_GC=1`. Without it, `install` records a link to its package path and then deletes every browser build that no valid link claims; the pin installs in a staging directory that is then renamed, and each repository version installs in a temporary one, so their links are broken and the next install in the shared `browsers` directory would delete the other versions' builds. After each install the host checks that the headless-shell executable exists and fails naming its path when it does not; the repository marker records that executable and is ignored, so the install runs again, when the file is gone. A pin whose directory exists but whose headless-shell build is gone (a deleted `browsers/chromium_headless_shell-<revision>`) is not provisioned: `node coordinator/browser-tools.ts` and every browser review, including one of a repository that uses the pin's own version or whose marker is valid, stop with an error that names the missing build's path, before Chromium launches. To repair it, stop any browser review that is running, delete the `playwright-<version>` directory the error names, and run `node coordinator/browser-tools.ts` again. A manual `playwright install` into the factory's `browsers` folder must set `PLAYWRIGHT_SKIP_BROWSER_GC=1`: without it Playwright's cleanup deletes every build no valid link claims, which are the pin's and the repository versions' builds the factory installed with the cleanup skipped. The tooling is per account, so provision it as the one that runs the factory, which need not be the operator's. When it is missing, an opted-in run stops before its first phase, with an error that names the home directory it checked and this command. A run of a repository off the allowlist does not look for it.

To change the version, edit the manifest, regenerate its lockfile (`pnpm install --lockfile-only` in `coordinator/browser-tools/`; it writes `pnpm-lock.yaml`) and provision again.

## The review sandbox

For an opted-in review the runner (`coordinator/browser-review-runner.ts`) opens a `review` sandbox on the task workspace, runs the repository's setup in it and closes it when the phase ends. It has the model sandbox's mounts and environment plus:

- `mach-register` and `mach-lookup` for names that start `org.chromium.Chromium.MachPortRendezvousServer.`, through Sandcastle's native `machServices` option, after the factory checks that the prefix is a dot-terminated namespace of at least three labels;
- the provisioned tooling, read-only, and `PLAYWRIGHT_BROWSERS_PATH`.

It has no host `/tmp`. The model, checks and baseline sandboxes of the same run are unchanged, so implementation and correction get no grant, also a correction that follows the review. The runner's own git reads stay on the model sandbox, and the source git guard covers the review sandbox from before it opens until after it closes.

Browser profiles and temporary files go to the agent's task-owned `TMPDIR`. The review prompt (`coordinator/prompts/review-browser.md`) gives the reviewer the Playwright path, the fixture server command and a private screenshot directory, says when screenshots are required (below), and asks it to cite the screenshot file, fixture, flow and viewport. The reviewer starts the server and the browser itself and is told to stop both.

## When screenshots are required

Each allowlist entry names the repository's UI paths (`uiPaths`). An entry ending in `/` matches every path under that directory, an entry ending in `*` matches every path that starts with the text before the `*` (a filename prefix), and any other entry matches that one file. A `*` anywhere else matches literally (there is no glob library), so a test over the allowlist rejects it. For `relomy/dk_dashboard` they are `src/components/`, `src/routes/`, `src/App.css`, `src/tailwind.css`, `src/lib/live*` (the live view models) and `src/lib/playerCardView.ts`. The list is coordinator code, so a head cannot edit its own requirement.

The runner lists the changed paths with `git diff --name-only --no-renames` from the review's diff base (the merge-base with the target branch for a pull request review, otherwise the starting commit), so a deleted file, and a file moved into or out of a UI directory, count. If that listing fails, the review fails, naming the command. When a path matches, the review prompt says up front that screenshots are required and names the matched paths ([visual-evidence.ts](../../coordinator/browser-review-runner/visual-evidence.ts)). The reviewer captures each changed route at the widths in the testing docs the repository's AGENTS.md points to, or 390 and 1440 pixels wide when they name none, unless the issue asks otherwise. When no path matches, the reviewer decides from the change whether to use the browser, and any screenshots it saves are retained and published all the same.

A match cannot be waived:

- A `reviewed` result that has no screenshot retention would keep (see [Evidence](#evidence)) is sent back once, in the same session, as the phase's [Correction turn](run-lifecycle.md#continuation-after-a-missing-result). The message names the matched paths, the capture default and the screenshot directory, and asks for the whole result again. A `blocked` or `question` result is not sent back: `blocked` stays the answer for a browser or app that does not run.
- A pull request text or invalid-result problem takes that one turn first, and the screenshots are then not asked for.
- A reply to that turn that cannot be used (no readable result, or unusable pull request text) is discarded, and the first result stands.
- If a `reviewed` review still has no screenshots, the run ends `human-review`, not `failed` or `blocked`, and the review comment opens with the coordinator's unmet visual evidence note, above the handoff tier and the review summary. The note names the matched paths, says no screenshots were retained and whether a Correction turn was spent on them, and if so whether its reply was unusable. A `blocked` or `question` result gets no note. The review summary and details are posted as the reviewer wrote them. To run the review again, apply `agent:review` again.
- A review whose browser could not start gets the same note, with no Correction turn.
- The note exists only where the review comment does: a run that publishes nothing and an [unreadable review result](run-lifecycle.md#unreadable-review-comment) have neither.

## When the browser is unavailable

Before the model starts, the host launches Chromium in the review sandbox, renders a page and takes a screenshot, under its own 60 second deadline. If the launch fails or the deadline passes, the review runs in the model sandbox without the grant. Missing tooling does not take this path: it has already [stopped the run](#provisioning). Nor does a repository that resolves its own `playwright`: after the factory's launch, the host launches Chromium through the repository's own `playwright` package, and a failed launch, a failed factory launch or the deadline stops the run with a `Browser environment error` that names the repository's Playwright version and the pin's. Its prompt carries the primary error (the Playwright error and the browser log line that explains it, not the launch command), asks it to record what it could not verify, and to return `blocked` for a material criterion that stays unverified, with the criterion and the missing evidence as the `blocker`. The coordinator also prints the error on stderr, records it in the phase evidence and keeps the full probe output in `<state-dir>/diagnostics/<task-id>/<task-id>-review-<attempt>-browser-startup.log`.

A setup command that fails in the review sandbox ends the run as any setup failure does, naming the commit that sandbox set up.

## Before screenshots

The reviewer captures in dark by default because the allowlisted repositories' screenshot rules ask for dark. `coordinator/prompts/review-browser.md` holds the rule, including when light captures are added.

Each browser review also serves its diff base (the merge-base with the target branch, otherwise the starting commit) beside the head, so the reviewer can capture "before" at 390 px for changed routes that exist at the base (`coordinator/browser-review-runner/browser-base.ts`, `coordinator/task-sandboxes.ts`). The "before" is best effort: a failure leaves the review's run, time and outcome as they would be without it, and only an abort of the run ends the review.

- **Worktree:** the base is checked out into a second worktree on the branch `<task branch>-before`, mounted into the review sandbox only, and given the repository's setup there. A leftover `-before` branch or worktree of an earlier or crashed review is removed first, and the checkout must be at the requested revision, so the base served is never a stale one. The source git guard treats the `-before` ref as the factory's own, like the task branch, around a review that takes a base and nowhere else.
- **Time:** the checkout, the setup and the server start share one cap of 2 minutes (`BASE_CAP_MS`), within the server's own 60 second deadline. At the cap the setup's processes are stopped, the reason is recorded and the main review starts without a base.
- **Mount:** when opening the review sandbox with the base mounted fails, the sandbox opens once more without the mount and the reason is recorded. A failure of that second open is the review's own, and an abort still ends it.
- **Teardown:** the base's setup commands and its server carry a random tag in their command line (`: <tag>;`). From the host, `stopTagged` (`coordinator/tagged-processes.ts`) sends SIGTERM to each tagged process group, and to the descendants of a tagged process that leads none, then SIGKILL after a short bounded wait (2 seconds each), whenever the review ends (success, failure, timeout, abort), at the cap, at a setup timeout and when the server start is interrupted by an abort or the host's timer. It signals from the host because Seatbelt refuses a signal from another sandbox instance, so a `kill` run in a second `exec` is refused. A process counts only when its command line carries the base's tag. The base worktree and branch are removed once the stop is confirmed, in native runs too ([ADR 0008](../adr/0008-native-cleanup.md)). When a process is still there after SIGKILL, the worktree and branch are kept and the failure is recorded in the run's private diagnostics (`<task>-review-base-cleanup-*.txt`), as is a worktree that cannot be removed or a checkout still arriving 5 seconds after the review ended. None of them fails the run, its `close()` or its lease; only a failure to close the review sandbox itself does, as ADR 0008 requires. Every step of the base is bounded: `ps` times out after 5 seconds, the removal of a leftover counts toward the 2 minute cap, and an abort ends the checkout wait at once.
- **Accepted limit:** a descendant of the base's setup or server that starts its own session and loses its parent carries no tag and is in no tagged group, so the tag stop can miss it; the run-end sweep below catches it when it works in one of the run's folders and was orphaned. This is within ADR 0008's best-effort cleanup (see [#1332](https://github.com/relomy/software_factory/issues/1332)).
- **Caption reason:** when the base could not be served, the caption of the screenshots block says `Before: not shown, the base could not be served (<reason>)`, with a reason from a fixed set (`coordinator/before-reasons.ts`): its checkout failed, its checkout was not at the requested commit, it could not be mounted in the review sandbox, its dependencies did not install, its setup timed out, preparing it took longer than 2 minutes, its server exited, its server did not answer in time, its server could not be started. The block publishes no other text. What the base printed stays in the run's evidence as `beforeDetail`. A route that is absent from the base, new or renamed, has a blank Before cell and no reason.

## Evidence

After the review sandbox closes, also when the review failed, the host copies screenshots into `<state-dir>/evidence/<task-id>/screenshots/review-attempt-<number>-<uuid>/` (directory `0700`, files `0600`). The reviewer, and any code of the head it runs, can write anything into the source directory, so the host keeps only regular files with one hard link, a plain `.png` name, a PNG signature and at most 5 MB, at most 12 of them, follows no link, and refuses a directory that is no longer the one it created. What it cannot read or copy is recorded as rejected and never changes the review's outcome. The phase evidence records `browserValidation` with the status, the retained files (name, path under the state directory, bytes), the rejected names with a reason and, when screenshots were owed and none was retained, the unmet visual evidence note (`unmetNote`). The review report cites the same file names.

## Publication to the pull request

The final review publishes the retained screenshots of its latest review attempt without a manual step. Settled limits:

- **Opt-in:** the browser allowlist is the opt-in. Only a repository whose target names a fixture-only server has screenshots, so publication needs no switch of its own. A review without retained screenshots publishes nothing.
- **Public repositories:** the images are as visible as the repository. The allowlist admits mock fixtures only, and the host publishes no other screenshot. There is no operator approval step.
- **Where:** one long-lived orphan branch, `pr-screenshots`, with one `pr-<number>/<run-id>/` folder per run (the task id), written by the host (`coordinator/publication/screenshot-publisher.ts`) from a temporary repository. A rejected push is retried on the new tip, at most four attempts, and is never forced. The host then reads the pushed tree back and compares each file's blob. A publish replaces only its own run folder and records the reviewed code commit in its commit message. The review comment embeds `![name](https://github.com/<owner>/<repo>/blob/<pr-screenshots-commit-sha>/pr-<n>/<run-id>/<name>.png?raw=true)`, never the branch name, so a later publish cannot break an earlier comment.
- **After the sandbox closes:** the host publishes and posts; the sandbox never gets a GitHub credential.
- **Failure:** the review comment says the screenshots could not be published and the review completes. The files stay in the run's evidence.
- **Review screenshots block:** for a factory-owned pull request, the coordinator writes the published screenshots into a part of the body it owns, between `<!-- software-factory:review-screenshots -->` and `<!-- /software-factory:review-screenshots -->` (`coordinator/publication/review-screenshots-block.ts`). The block replaces the first complete block; otherwise the "pending review" line; otherwise it goes at the end of `## Evidence`; otherwise a new `## Evidence` is added just above the footer. Markers inside code fences are ignored, only the first complete pair is replaced, and an unclosed start marker counts as absent. A caption names the code commit and run, says when the head has moved since, and says when the evidence is an isolated render or a stated gap (the reviewer's `screenshotEvidence`; a missing one is the fixture route). A table has one row per screenshot. A later review that publishes screenshots replaces the block; one that publishes none keeps the images and updates the caption. Older runs' screenshots stay in their review comments. The coordinator reads the body again immediately before each write and keeps every other byte, so a person's edit survives; GitHub offers no compare-and-swap, so a window of milliseconds remains. The reviewer cannot edit the description (ADR 0019): its prompt says the harness places its screenshots and gives it the evidence ladder (fixture route, isolated render, stated gap).
- **Not owned:** a pull request the factory does not own keeps its body, and its screenshots stay in the review comment.
- **Block failure:** a failed write of the block alone leaves the review complete and adds a line to the review comment. A failed screenshot publish leaves the body untouched, an existing block included, unless the footer needs its edit anyway.
- **Private repositories:** the images render on github.com; the GitHub mobile app shows a link instead.
- **Cleanup:** none. The branch is not pruned; old `pr-<n>/` folders can be removed by hand.

## Deadlines and cleanup

The run's deadline also closes the review sandbox from the host, without waiting for the native run to stop its processes; `runner.close()` closes it too. Cleanup stays best-effort ([ADR 0008](../adr/0008-native-cleanup.md)). Playwright starts Chromium in its own process group, which closing the sandbox does not signal: Chromium exits when the Playwright process driving it is killed and its pipe closes. A process that leaves the sandbox's process groups and does not depend on them can survive.

When a run of any type ends, after its sandboxes close, the coordinator also sweeps once from the host for leftover processes ([ADR 0008](../adr/0008-native-cleanup.md), `coordinator/leftover-processes.ts`), such as a fixture server a reviewer started and did not stop. A leftover is a process of the coordinator's own user whose parent is PID 1 and whose working directory (`lsof -a -d cwd`, real paths, on a path boundary) is inside the run's runtime folder or a worktree the run created; it and its descendants get SIGTERM, a short wait, then SIGKILL. The shared checkout is not one of the run's folders, so a process there is left alone. The processes stopped, and any that could not be, are listed in the run's private diagnostics (`<task>-leftover-processes-*.txt`). The sweep runs outside the close's `CLEANUP_TIMEOUT_MS` window; one that fails or exceeds 20 seconds is recorded and changes neither the run's outcome, its close nor its lease. Accepted misses: a process that changed its working directory outside the run's folders, a leftover whose parent is still alive when the run ends (an open shell), and a run whose coordinator crashed.

## Tests

The unit tests use fake sandboxes and run everywhere, everywhere. `coordinator/browser-inline-review.test.ts` and `coordinator/browser-entry-startup.test.ts` make whole runs through the CLI. Fake sandboxes are not evidence of what Seatbelt allows. These use real Sandcastle and Seatbelt with no model and no credential, and skip with a reason where they cannot run:

| Test                                          | Covers                                                                                                                                                                                       | Needs                                                |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `coordinator/seatbelt-mach-rules.test.ts`     | the rule grants the rendezvous prefix; unrelated Mach names stay denied                                                                                                                      | macOS, `python3`                                     |
| `coordinator/browser-review-seatbelt.test.ts` | through the runner: Dashboard fixtures, navigation, screenshot, the Mach boundary, no surviving process after a normal exit, a script that closes nothing, and the deadline; a non-opted run | also `FACTORY_TEST_DASHBOARD_CHECKOUT` and a network |

```sh
FACTORY_TEST_DASHBOARD_CHECKOUT=/path/to/dk_dashboard \
  node scripts/run-unit-tests.mjs coordinator/browser-*.test.ts coordinator/seatbelt-mach-rules.test.ts
```

The checkout is cloned, never written. `FACTORY_TEST_BROWSER_TOOLS_ROOT` names tooling provisioned elsewhere than the account's default. In the Dashboard test a scripted stand-in for the `codex` CLI does what the review prompt asks; it shows that the factory's side works, not how a model uses it.

## Reviewer acceptance pass

A model-backed review of a small visible UI change, for the operator to run. It reviews a real pull request and can comment on it, push a review commit and mark it ready.

1. Open a small Dashboard pull request with a visible change, for example: show the number of listed players beside the Live view's `Players` heading, updating as the `All`, `Still to play` and `On a VIP` filters change. It needs an interaction to verify, and a narrow viewport can show a layout fault. Make that throwaway change in a scratch clone of `relomy/dk_dashboard`, not in the coordinator's checkout (`$HOME/.local/share/software-factory/checkouts/relomy/dk_dashboard`), which step 2 passes as `--repo`. Run the repository's own checks (format, lint, typecheck, tests) before opening the pull request; a fixture that fails them ends the review at `checks-failed` before the model starts.
2. From a coordinator checkout that holds this feature:

```sh
npm run setup && node coordinator/browser-tools.ts
node coordinator/cli.ts review --pr <number> \
  --repo "$HOME/.local/share/software-factory/checkouts/relomy/dk_dashboard" \
  --runner sandcastle --provider codex --model gpt-6.1-terra --deadline-minutes 30 \
  --codex-home "$HOME/.local/share/software-factory/codex-home"
```

3. It passes when the report cites a screenshot file with the fixture, flow and viewport; the phase evidence records `browserValidation` `ready` and retains that file; the reviewer's session shows it opened the image; and no Vite or Chromium process of the run remains.
