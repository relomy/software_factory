# Command report

Where run time goes by phase, which shell commands of factory runs are slow, which tool calls cost the most tokens and which errors repeat, each beside the previous period of equal length. It is run by hand on the factory's Mac, reads only the run folders and prints a summary; it writes nothing to GitHub, and nothing to disk but the page `--html` names. It is separate from `scripts/run-report.ts`, which reads totals from GitHub comments.

```sh
node scripts/command-report.ts --since 2026-12-20 --until 2026-12-26 --html phases.html
```

Both days are included, in UTC; `--until` defaults to today. `--repo owner/name` keeps one repository, `--top N` sets the rows per table (15), `--html <file>` also writes the time-by-phase figures as one self-contained page with a chart (the file must be outside the diagnostics folder) and `--diagnostics <directory>` reads another folder than the factory's.

## Time by phase

For Implement and Review runs: each run's time from its `run-started` to its `run-ended` event, divided so that every moment counts once. A run is in the period it started in.

A model turn is placed by the name the coordinator gave its `<task>-<turn>.stream.jsonl` file, never by the wording of a prompt. `run-summary-<runId>.json` `phases[]` is not used for this: it has one `review` phase for the whole review and its fix.

| phase                        | turns                                                                                                                   |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Writing the change           | `implementation-N`, with its resumed turns                                                                              |
| Reviewing                    | `review-N-standards`, `review-N`, its `-correction-check`, `-continuation` (the findings list) and `-correction-settle` |
| Fixing what the review found | `review-N-correction-fix` and `-repair`                                                                                 |
| The coordinator's checks     | from the end of a checks setup to the last `check-*` file of that attempt (its modification time)                       |
| Everything else              | screenshots, the pull request text, `correction-N` and `conflict-N` turns, setup commands, and time between records     |
| Unknown                      | a turn with any other name, and time no record covers in a run with a record missing                                    |

The name patterns are at the top of `scripts/command-report/phases.ts`. A renamed or new turn shows as unknown until it is added there.

- **Inside a phase:** _tests and checks_ is time a test, lint, type or format command was running (the coordinator's checks are all of this); _other_ is other tool calls and waiting for a background task; the _model's own time_ is the rest of the turn. A call sent to the background returns at once, so waiting for it is other. A command line that chains a check with another command counts wholly as tests and checks.
- **A record is missing** when a turn has no result, a request in a transcript is in no turn, a run has no turn, a stream file has no timed line or cannot be read, a check file has no setup before it, or a checks setup has no check file after it. Checks in a repository with no setup commands have no setup record to start from, so their time is unknown. Such runs are counted. Runs with no `run-ended` are counted and left out. A period with unknown time prints _not recorded_, not zero, for a phase with no time.
- Stream files are kept from about 2026-12-17, so earlier periods are mostly unknown.

## Reading it

- **Command names** are built from known words, so that no argument's text is printed. The rule is at the top of `scripts/command-report/command-names.ts`.
- **Chains.** A transcript has one time for a whole command line. With one slow command in it, the time goes to that command. With two or more, the line is its own row, such as `npm run lint + npm test`, and its time is never split. Chains of only quick commands appear only in the shell-time table. A pipeline counts as its first slow command, or else the command that feeds it.
- **Result unknown.** A check piped into `tail`, or followed by `;` and another command, reports the other command's exit status. Such a call is neither a pass nor a failure. A wrapper that logs each slow command's own time and result is planned separately.
- **Tokens are estimates.** Usage is recorded per model request, not per call: characters / 2.45, plus the cost of later requests re-reading the call, weighted as in the run report.
- **Errors** come from a fixed list of known messages, each counted once per call.
- **Not covered:** Codex sessions (counted, not read), coordinator checks and setup commands.

## What it reads

The run folders directly under the diagnostics folder: each run's lifecycle file (when it started and ended), its run summaries (the repository and operation), its Claude transcripts, its turns' stream files, its setup records and the modification times of its check files. The summaries alone are not enough, because they cut a command at 1,000 characters and keep no output or result size. No symbolic link is followed and nothing else is opened.

## Who can read the evidence, and for how long

As checked on the factory's Mac on 2026-12-27:

- The diagnostics folder is under the factory user's `~/.local/share/software-factory/coordinator/`. The factory user owns it; directories are `0700` and transcripts `0600`. The operator's account also has a read ACL on it, which is how this report runs without switching user. Whether a script or a person added that ACL is not recorded. The report changes no permissions.
- No expiry was found: [pruning](../coordinator/README.md#pruning-retained-run-storage) removes dependency folders, caches and issue inputs, not diagnostics. Treat retention as indefinite but not promised.
