# 0013: A GitHub App installation token is the factory's writer identity

Status: proposed 2026-12-02 (operator decision on [#614](https://github.com/relomy/software_factory/issues/614)). The 2026-12-03 spike results are recorded under Open items; implementation follows once the remaining open items are settled. Supersedes the rejected alternative "A GitHub App writer identity" in [ADR 0009](0009-github-requests-operations-coordinator-decides.md) and amends its "single trusted writer" wording.

## Context

[ADR 0009](0009-github-requests-operations-coordinator-decides.md) rejected an App writer identity as "not worth operating for one person; a fine-grained token suffices". That held while the factory wrote to one repository. The factory now forwards requests for several repositories (the registry `scripts/forwarded-repos.ts`, [#613](https://github.com/relomy/software_factory/pull/613)), each with its own fine-grained PAT owned by `relomy`, so every onboarding mints, scopes, rotates and records another PAT. Onboarding `relomy/nba_sheet` and `relomy/mystop_notifier` is on hold for this reason. Factory writes (pushes, pull requests, comments, activity labels) are also indistinguishable from the operator's own.

The evidence is in [#614](https://github.com/relomy/software_factory/issues/614) and its report (`github-app-identity-2026-12-02.md` in the software_factory wiki attachments). The writer rules live in [writer-identity.md](../coordinator/writer-identity.md).

## Decision

- **The App replaces per-repo writer tokens for factory writes.** Pushes, pull requests, comments and activity labels are written by an installation token, so they are authored by `<app>[bot]`.
- **The operator stays the requester.** The operator still applies the `agent:*` request labels and triggers `workflow_dispatch`. `FACTORY_DISPATCH_TOKEN` (an owner PAT in the source repositories) stays, so the owner actor gate in `factory.yml` and the latest-label-actor check in the forwarded request are unchanged. Moving dispatch to the App would put its private key into each source repository's secrets.
- **Each run mints its own token on the host.** Before the first GitHub call the coordinator signs a short-lived App JWT with the private key and exchanges it for an installation token scoped to the run's one repository and the operation's minimal permission subset (the table in [ci.md](../ci.md)). Never Workflows, Administration or Actions. The sandbox never sees the private key or the JWT, and still never holds a GitHub credential.
- **`writerAccess` stays the single seam.** The new source yields the same token to the existing consumers (git header, `GH_TOKEN`, `FACTORY_WRITER_TOKEN`, redaction). Saved run state gains a writer identity mode for the App, with a login of `<slug>[bot]`; the token is never recorded.
- **The private key is operator-owned**: an owner-only file under the same location rules as a token file (outside repositories, tmp, state and evidence, sandbox read roots and the Codex home), never an Actions secret or variable.

## Considered options

- Keep per-repo fine-grained PATs (ADR 0009's choice): cost grows with every repository and writes stay indistinguishable from the operator's.
- One shared PAT across repositories: widens a single credential to every repository without bot attribution.
- Move `FACTORY_DISPATCH_TOKEN` to the App: puts the private key in each source repository's secrets, a different trust domain.

## Consequences

- **Blast radius.** The private key can mint a token for every repository the App is installed on. A leak is wider than one per-repo PAT, though each minted token is one repository, one hour and minimal permissions. Install the App only on repositories the factory serves.
- **"Single trusted writer" (ADR 0009) now means a single trusted operator and key.** The workflow still runs default-branch code with the operator account's full access; that is unchanged.
- **Attribution.** Pull requests and comments are authored by `<app>[bot]`, so the operator can approve factory pull requests. No code reads the author, and Review admission is by run marker, not author.
- **Code that breaks and must change** (see the report): the forwarded request's `gh api user` owner check, `resolveWriterIdentity` and its strict-mode `MISSING_LOGIN`, and Explore's attributable-login refusal. Also to change: the saved Explore `{mode, login}` republication match, the `api user` entry in the writer-failure allowlist, report wording, and the glossary's Writer identity modes.
- **Docs follow with the implementation**, not with this ADR: `writer-identity.md`, `ci.md` (token scoping, owner gate, forwarded provisioning), `GLOSSARY.md`, `architecture.md` pointers.
- Out of scope: the read-only private-git setup PAT, `dk_results` implement and review, onboarding the two held repositories.

## Open items

The 2026-12-03 spike (a throwaway App on `relomy/dk_results`, evidence in `app-spike-2026-12-03.md` in the software_factory wiki attachments; [#614](https://github.com/relomy/software_factory/issues/614)) resolved items 1 to 3 and confirmed the gap in item 5. Items 4, 6 and 7 stay open, and item 8 is new. These are unverified unless marked resolved, not decisions.

1. **Resolved by the 2026-12-03 spike.** Identity source. `GET /user` with an installation token returns 403 (`Resource not accessible by integration`). `GET /app` with the JWT returns 200 with `slug` and `id`, so the writer login is `<slug>[bot]`. `GET /users/<slug>[bot]` returns the bot user id (type `Bot`).
2. **Resolved as a required change by the 2026-12-03 spike.** Commit authorship. With the operator's global git identity in place, a commit pushed with the App token is attributed to the operator (`author.login` and `committer.login` both `relomy`); authorship follows the commit identity, not the push credential. The coordinator must set author and committer to the bot noreply identity `<id>+<slug>[bot]@users.noreply.github.com` (id from `/users/<slug>[bot]`), which attributed both to `<slug>[bot]`. Commits stay unsigned.
3. **Resolved for `dk_results` by the 2026-12-03 spike.** The App's pull request was authored by the bot, the operator approved it (`reviewDecision: APPROVED`), and CI started with no `action_required` (fork-approval policy `first_time_contributors`). `dk_results` has no branch protection, no rulesets and no rules for `main`. Repositories that do have protection, rulesets or required reviews are not yet tested.
4. Hand-rolled RS256 JWT with `node:crypto` and one `fetch` (recommended in the report) versus `@octokit/auth-app`. The spike used the hand-rolled form without a dependency and it worked; the choice is not yet decided.
5. Token lifetime against resumed or retried runs: still open (the token's `expires_at` is one hour; resume and retry were not tested). **The redaction gap is confirmed by the 2026-12-03 spike.** The installation token is the stateless format `ghs_<appid>_<JWT-like>` (390 characters) containing `.` and `-`, so the `push-output.ts` pattern matches the prefix but leaves a residual after replacement. Exact-value redaction of `FACTORY_WRITER_TOKEN` covers a verbatim leak, but a substring or URL-encoded form would leave part of the token visible. [#644](https://github.com/relomy/software_factory/issues/644) tracks the pattern change.
6. One App for all repositories or one per repository, and the registry shape for installation IDs. The spike tested a single installation.
7. Pass the token in memory, or write an ephemeral token file to keep `--writer-token-file` semantics. The spike passed it as an env-only git header and it never appeared in argv; the choice is still open.
8. **New.** Activity-label noise in source repositories. Any `labeled` or `unlabeled` event restarts CI, and the forwarded `Factory dispatch` run in `dk_results` (`pull_request_target`) ended `startup_failure` (run 47093373627) when the App added `agent:in-progress`. Earlier `startup_failure` runs (47016646477, 47081430321) predate the repository Actions policy the operator added on 2026-12-03, which allows `issues` and `pull_request_target` for `factory-dispatch.yml` with actors limited to `relomy`; after it, `relomy`'s run 47083503728 succeeded. The likely cause is that the policy blocks the App as actor; this is unverified. If so, App-written activity labels on pull requests may leave a failed `Factory dispatch` run each time in the source repositories' Actions. Decide whether to allow the App actor in the policy, skip the label write, or accept the noise.
