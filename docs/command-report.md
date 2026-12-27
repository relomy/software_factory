# Command report

Which shell commands of factory runs are slow, which tool calls cost the most tokens and which errors repeat, each beside the previous period of equal length. It is run by hand on the factory's Mac, reads only the run folders and prints a summary; it writes nothing, to GitHub or to disk. It is separate from `scripts/run-report.ts`, which reads totals from GitHub comments.

```sh
node scripts/command-report.ts --since 2026-12-20 --until 2026-12-26
```

Both days are included, in UTC; `--until` defaults to today. `--repo owner/name` keeps one repository, `--top N` sets the rows per table (15) and `--diagnostics <directory>` reads another folder than the factory's.

## Reading it

- **Command names** are built from known words, so that no argument's text is printed. The rule is at the top of `scripts/command-report/command-names.ts`.
- **Chains.** A transcript has one time for a whole command line. With one slow command in it, the time goes to that command. With two or more, the line is its own row, such as `npm run lint + npm test`, and its time is never split. Chains of only quick commands appear only in the shell-time table. A pipeline counts as its first slow command, or else the command that feeds it.
- **Result unknown.** A check piped into `tail`, or followed by `;` and another command, reports the other command's exit status. Such a call is neither a pass nor a failure. A wrapper that logs each slow command's own time and result is planned separately.
- **Tokens are estimates.** Usage is recorded per model request, not per call: characters / 2.45, plus the cost of later requests re-reading the call, weighted as in the run report.
- **Errors** come from a fixed list of known messages, each counted once per call.
- **Not covered:** Codex sessions (counted, not read), coordinator checks and setup commands.

## What it reads

The run folders directly under the diagnostics folder: each run's lifecycle file (when it started), its run summaries (the repository) and its Claude transcripts. The summaries alone are not enough, because they cut a command at 1,000 characters and keep no output or result size. No symbolic link is followed and nothing else is opened.

## Who can read the evidence, and for how long

As checked on the factory's Mac on 2026-12-27:

- The diagnostics folder is under the factory user's `~/.local/share/software-factory/coordinator/`. The factory user owns it; directories are `0700` and transcripts `0600`. The operator's account also has a read ACL on it, which is how this report runs without switching user. Whether a script or a person added that ACL is not recorded. The report changes no permissions.
- No expiry was found: [pruning](../coordinator/README.md#pruning-retained-run-storage) removes dependency folders, caches and issue inputs, not diagnostics. Treat retention as indefinite but not promised.
