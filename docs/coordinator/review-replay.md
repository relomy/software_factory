# Review replay

A replay re-runs the Review stage on a fixed set of pull requests and records what it found, so a change to the review (prompt, gate, sandbox or model) is measured the same way each time. Background: #1139, #1143.

## Files

- `scripts/review-replay-manifest.json`: the pull requests to replay (`repository`, `number`) and each one's known defects (`id`, `text`, `keywords`). It holds no host paths. Add a defect when someone records one; a pull request may start with none (software_factory 1125).
- `scripts/review-replay-baseline.json`: the six Review runs from #1139 as a saved report, so a comparison needs no old code. It was written by hand: every defect `not-matched`, 0 findings, about 5 commands, seconds not recorded (`null`).
- `scripts/review-replay-cli.ts`: the `replay` and `compare` commands. The pure parts (manifest, scoring, report, comparison) are in `scripts/review-replay.ts`.

## Run a replay

```sh
node scripts/review-replay-cli.ts replay --out candidate.json \
  --checkout relomy/software_factory=/path/to/checkout \
  --provider claude --model <model> --prompt-revision <git ref>
```

For each manifest entry the harness runs `node coordinator/cli.ts --review-pr <n> --repo <checkout> --runner sandcastle` with a throwaway `--state-dir`, reads the run summary the run wrote (`diagnostics/<task>/run-summary-<runId>.json`) and the run record the CLI printed, and saves the report.

- An entry with no `--checkout` for its repository, or whose pull request `gh pr view` cannot read, prints `skipped: not accessible: <repo>#<n>` and is recorded as skipped. It is never an error: the software_factory entries alone run and score to completion. The factory_ops entries (174, 176) are optional inputs.
- `--prompt-revision` names the coordinator revision whose prompts are under test. The review uses the prompts of the checkout the harness runs from, so the ref must resolve to that checkout's HEAD; the harness refuses otherwise. The report records the commit.
- The review is the real command. It posts its review comment and labels on the pull request and pushes any fix it makes, and it refuses a pull request that is closed, merged or from a fork. Point `--checkout` at a repository where each manifest pull request is open and safe to review again.

## The report

One file per harness run, one entry per manifest pull request: the options used (`provider`, `model`, `promptRevision`); `findings` submitted and fixed; `review` (the findings, criteria and gate); `toCheck` (the "Check before merging" lines); `commands` (model commands, all phases); `seconds` (wall time); and for each known defect `matched` or `not-matched` with the matching text. Matching is by the manifest's keywords, case-insensitive, over each finding's title, path and body and over the to-check lines. No model scores. A keyword that is too loose inflates `matched`: read the matching text before trusting it.

An entry's `status` is `replayed`, `no-result` (the run ended with no accepted review), `skipped` or `failed` (the review refused or crashed; `skipReason` says why).

## Compare two reports

```sh
node scripts/review-replay-cli.ts compare scripts/review-replay-baseline.json candidate.json
```

Per pull request, the output lists the defects newly found (`matched` only in the candidate) and lost (`matched` only in the baseline), then `commands`, `seconds` and `findings` as candidate minus baseline (`+4` is four more). `n/a` means one side did not record the figure. A pull request not replayed on both sides is named with the reason instead. A change that is not a clear gain on defects found, at a cost in commands and time you accept, is not an improvement.
