# Review replay

A replay re-runs the Review stage on a fixed set of pull requests and records what it found, so a change to the review (prompt, gate, sandbox or model) is measured the same way each time. Background: #1139, #1143.

## Files

- `scripts/review-replay-manifest.json`: the pull requests to replay (`repository`, `number`, an optional `head`; see [Pinned heads](#pinned-heads)) and each one's known defects (`id`, `text`, `keywords`, an optional `limitedBy` and an optional `scoring`). It holds no host paths. `limitedBy` says what keeps a review from confirming the defect by running tests (for 1128's `rebuilt-env-escapes-sweep`, `sandbox: /bin/ps denied (#1147)`, until #1147 lands; `reviewer-ps-denied` carries `scoring` instead); it is not scored, it is copied into each report's defect and `compare` prints it beside a limited defect the candidate did not match. Add a defect when someone records one; a pull request may start with none (software_factory 1125).
- `scripts/review-replay-baseline.json`: the six Review runs from #1139 as a saved report, so a comparison needs no old code. It covers only those six pull requests, so a manifest pull request added later (software_factory 1153, 1171, 1179, factory_ops 190) shows as `only in candidate`. It was written by hand, and its `note` says so (`compare` prints each report's `note` first): every defect `not-matched`, 0 findings, about 5 commands, seconds not recorded (`null`).
- `scripts/review-replay-cli.ts`: the `replay` and `compare` commands. The manifest parser is `scripts/review-replay-manifest-parser.ts`; the other pure parts (scoring, report, comparison) are in `scripts/review-replay.ts`.

## Run a replay

```sh
FACTORY_APP_SLUG=<slug> node scripts/review-replay-cli.ts replay --out candidate.json \
  --checkout relomy/software_factory=/path/to/checkout \
  --provider claude --model <model> --prompt-revision <git ref> \
  --claude-token-file /absolute/private/directory/token
```

`--claude-token-file <file>`, `--codex-home <dir>` and `--keep-state <dir>` are optional. The harness forwards each, verbatim, to every `review` run and omits it when not given; the coordinator refuses ambient auth, so a `--provider claude` replay needs `--claude-token-file` ([claude.md](claude.md)). `--keep-state <dir>` keeps each replay's state directory, which holds the review transcript and diagnostics, so a surprising result can be investigated. The state directory is `<dir>/<owner>__<repo>-<n>`, the CLI prints it as `keeping state: <path>`, and nothing removes it. It holds the review's session transcript and diagnostics, so treat it as private (the top-level `<dir>` is created with mode 0700) and remove it after use. Without the flag it is a temporary directory removed after the replay. A state directory that already exists is refused (before any model run), so use a new `<dir>` or remove the old one. The report never records the path.

The harness does not check the provider and flag pairing: `review` refuses a wrong one, and that run is recorded as `failed`. The report records provider, model and prompt revision only, never a credential value or path.

`FACTORY_APP_SLUG=<slug>` lets a replay admit pull requests the factory's App wrote while you run under a plain `gh` login. Review trusts the App's own login only in a github-app session, which needs the App's private key. In a replay under any other session, with the slug set, the coordinator trusts `<slug>[bot]` instead; no key is read. The check is unchanged: the author's type must be `Bot` and the login must match exactly, so the same login with type `User` is refused. This is safe for a replay because a `<slug>[bot]` Bot login belongs only to that App and a replay writes nothing to GitHub. Without the slug, the factory's pull requests are refused as untrusted authors. A review that is not a replay, and every other command, keep the old trust policy.

A replay reads GitHub and writes nothing there: it runs `review --replay`, which posts no review comment, adds no label, pushes nothing and posts no ended-run report ([coordinator/README.md](../../coordinator/README.md#review-a-factory-pull-request)). A reviewer's fix commit stays in the run's workspace. `--provider` and `--model` are required (the coordinator needs an explicit model with the sandcastle runner).

For each manifest entry the harness runs `node coordinator/cli.ts review --pr <n> --repo <checkout> --replay --runner sandcastle --provider <p> --model <m>` with a throwaway `--state-dir` (kept with `--keep-state`), reads the run summary the run wrote (`diagnostics/<task>/run-summary-<runId>.json`) and the run record the CLI printed, saves the report, and removes the state directory unless `--keep-state` was given. The run record and summary carry `replay: true`.

- An entry with no `--checkout` for its repository prints `skipped: not accessible: <repo>#<n>` and is recorded as skipped. A merged or closed pull request is replayed from its recorded head. A pull request the review cannot read is recorded as `failed`. None of these stops the replay: the software_factory entries alone run and score to completion. The factory_ops entries (174, 176, 190) are optional inputs.
- A run that leaves no readable run summary is recorded as `failed` with the reason, and the replay goes on; the report is always written.
- `--prompt-revision` names the coordinator revision whose prompts are under test. The review uses the prompts of the checkout the harness runs from, so the ref must resolve to that checkout's HEAD; the harness refuses otherwise. The report records the commit.
- The review is the real one with no GitHub writes. It refuses a pull request from a fork or an untrusted author.

## Pinned heads

By default a replay reviews the pull request at the head GitHub reports, which for a merged pull request is its final head. A defect that was found and fixed before merge exists only at an earlier commit, so a review of the final head can never catch it. An entry's optional `head` (a full 40-hex sha, lower-cased on parse) pins the commit: the harness passes it as `--head <sha>` to that entry's `review --replay` and omits `--head` for an entry without one. The report records the head on each pinned entry (`head`); an unpinned entry has none.

`review --replay` finds a non-final commit by fetching its sha from `origin` first, then `refs/pull/<n>/head`. That ref carries only the final head, so a commit a force-push dropped is on no ref and only the sha fetch reaches it (GitHub serves a commit by sha while it is still stored). A pinned commit that cannot be fetched fails that entry, naming the sha.

A pinned head also pins what the review reads of the pull request. The run marker resolves against today's body, as it always did, but the body the review sees is the one before the pinned commit: the pull request's body as of that commit's committer date, from the body's edit history (`coordinator/pull-request-body-history.ts`). A pull request opened after the commit, or edited since with no earlier body left, gets an empty body, never today's. An edit by anyone but the pull request's author is not used. A replay holds no writers, so it reads no discussion at all. Without `head` the review reads today's body. Pin one commit per entry: software_factory 1128 is pinned to its first commit, where its docs and rebuilt-env defects exist. A defect the final body gives away (software_factory 1124 says its defect was fixed) no longer needs `limitedBy` once its entry is pinned.

The review says which body it read on its error output (`replay pull request body: current|as-of-head|none`); the report records it as each entry's `body`.

A defect may carry `scoring`: `sandbox-property` (`reviewer-ps-denied`: the review sandbox denies `/bin/ps`, which is not a defect in the pull request) or `real-run-only` (`replay-cannot-pass-claude-token-file`: it shows only on a real run with a Claude token the sandbox does not hold). Neither is ever `matched`. Either way a defect with a `scoring` scores `could-not-run` whether or not the review hit a keyword, so it leaves the defect score in every case and shows only in the per-entry count. A `sandbox-property` defect takes its matching text from any keyword the review's text contains; a `real-run-only` one takes its matching text only from a keyword in an `audit.couldNotRun` row. The replay prints the `could-not-run` count per entry.

## The report

One file per harness run, one entry per manifest pull request: the options used (`provider`, `model`, `promptRevision`); `findings` submitted and fixed; `review` (the findings, criteria and gate); `toCheck` (the "Check before merging" lines); `commands` (model commands, all phases); `seconds` (wall time); and for each known defect `matched` or `not-matched` with the matching text. Matching is by the manifest's keywords, case-insensitive, over text the review produced: each finding's title, path, body and reason, the reasons the reviewer wrote on criteria, and the review's `audit` rows: `couldNotRun` (command and error), `defects` (defect and detail) and `risks` (risk and outcome). An audit row's matched text starts with its table (`audit.couldNotRun: ...`), so a report shows where it came from. `commandsRun` and `claims` restate the run's input and are not scored. Scoring is keyword-only, so a negated reason ("stale docs: none found") can still score `matched`; write manifest keywords as specific phrases. A criterion's name and location come from the issue and are not scored. No model scores. A keyword that is too loose inflates `matched`: read the matching text before trusting it.

An entry's `status` is `replayed`, `no-result` (the run ended with no accepted review), `skipped` or `failed` (the review refused or crashed, or left no readable run summary; `skipReason` says why).

## Compare two reports

```sh
node scripts/review-replay-cli.ts compare scripts/review-replay-baseline.json candidate.json
```

Per pull request, the output lists the defects newly found (`matched` only in the candidate) and lost (`matched` only in the baseline), then `commands`, `seconds` and `findings` as candidate minus baseline (`+4` is four more). `n/a` means one side did not record the figure. A pull request not replayed on both sides is named with the reason instead. A change that is not a clear gain on defects found, at a cost in commands and time you accept, is not an improvement.
