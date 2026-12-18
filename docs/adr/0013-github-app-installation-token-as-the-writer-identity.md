# 0013: A GitHub App installation token is the factory's writer identity

Status: proposed 2026-12-02 (operator decision on [#614](https://github.com/relomy/software_factory/issues/614)); its open items were settled by the 2026-12-03 spike and the operator's decisions of 2026-12-03 (the spec on [#614](https://github.com/relomy/software_factory/issues/614)), recorded under Open items. Implemented for Explore in [#656](https://github.com/relomy/software_factory/issues/656) and for Implement, Review and DK Results forwarded requests in [#657](https://github.com/relomy/software_factory/issues/657). Dashboard and Software Factory's own label requests moved to it, and the writer token-file source was removed, in [#660](https://github.com/relomy/software_factory/issues/660). Supersedes the rejected alternative "A GitHub App writer identity" in [ADR 0009](0009-github-requests-operations-coordinator-decides.md) and amends its "single trusted writer" wording.

## Context

[ADR 0009](0009-github-requests-operations-coordinator-decides.md) rejected an App writer identity as "not worth operating for one person; a fine-grained token suffices". That held while the factory wrote to one repository. The factory now forwards requests for several repositories (the registry `scripts/forwarded-repos.ts`, [#613](https://github.com/relomy/software_factory/pull/613)), each with its own fine-grained PAT owned by `relomy`, so every onboarding mints, scopes, rotates and records another PAT. Onboarding `relomy/nba_sheet` and `relomy/mystop_notifier` is on hold for this reason. Factory writes (pushes, pull requests, comments, activity labels) are also indistinguishable from the operator's own. <!-- docs-paths: ignore-next-line -->

The evidence is in [#614](https://github.com/relomy/software_factory/issues/614) and its report (`github-app-identity-2026-12-02.md` in the software_factory wiki attachments). The writer rules live in [writer-identity.md](../coordinator/writer-identity.md).

## Decision

- **The App replaces per-repo writer tokens for factory writes.** Pushes are made with an installation token, and pull requests, comments, reviews and activity labels are written by it, so those are authored by `<app>[bot]`. Commits keep the identity they were made with (see Attribution).
- **The operator stays the requester.** The operator still applies the `agent:*` request labels and triggers `workflow_dispatch`. `FACTORY_DISPATCH_TOKEN` (an owner PAT in the source repositories) stays, so the owner actor gate in `factory.yml` and the latest-label-actor check in the forwarded request are unchanged. Moving dispatch to the App would put its private key into each source repository's secrets.
- **Each run mints its own token on the host.** Before the first GitHub call the coordinator signs a short-lived App JWT with the private key and exchanges it for an installation token scoped to the run's one repository and the operation's minimal permission subset (the table in [forwarded-requests.md](../forwarded-requests.md)). Never Workflows, Administration or Actions. The sandbox never sees the private key or the JWT, and still never holds a GitHub credential.
- **`writerAccess` stays the single seam.** The new source yields the same token to the existing consumers (git header, `GH_TOKEN`, `FACTORY_WRITER_TOKEN`, redaction). Saved run state gains a writer identity mode for the App, with a login of `<slug>[bot]`; the token is never recorded.
- **The private key is operator-owned**: an owner-only file under the same location rules as a token file (outside repositories, tmp, state and evidence, sandbox read roots and the Codex home), never an Actions secret or variable.

## Considered options

- Keep per-repo fine-grained PATs (ADR 0009's choice): cost grows with every repository and writes stay indistinguishable from the operator's.
- One shared PAT across repositories: widens a single credential to every repository without bot attribution.
- Move `FACTORY_DISPATCH_TOKEN` to the App: puts the private key in each source repository's secrets, a different trust domain.

## Consequences

- **Blast radius.** The private key can mint a token for every repository the App is installed on. A leak is wider than one per-repo PAT, though each minted token is one repository, one hour and minimal permissions. Install the App only on repositories the factory serves.
- **"Single trusted writer" (ADR 0009) now means a single trusted operator and key.** The workflow still runs default-branch code with the operator account's full access; that is unchanged.
- **Attribution.** Pull requests, comments, reviews and activity labels are authored by `<app>[bot]`, so the operator can approve factory pull requests and is notified of factory activity. Commits on those pull requests stay operator-authored by default: the coordinator sets no commit identity, and authorship follows the commit identity, not the push credential (open item 2). A factory pull request is therefore bot-authored while its commits are operator-authored. No code reads the author, and Review admission is by run marker, not author. (Amended 2026-12-09, see the amending note: the decision stands; host drift briefly broke it.)
- **Code that breaks and must change** (see the report): the forwarded request's `gh api user` owner check, `resolveWriterIdentity` and its strict-mode `MISSING_LOGIN`, and Explore's attributable-login refusal. Also to change: the saved Explore `{mode, login}` republication match, the `api user` entry in the writer-failure allowlist, report wording, and the glossary's Writer identity modes.
- **Docs follow with the implementation**, not with this ADR: `writer-identity.md`, `ci.md` (token scoping, owner gate, forwarded provisioning), `GLOSSARY.md`, `architecture.md` pointers.
- Out of scope: the read-only private-git setup PAT, enabling `dk_results` implement and review (done separately in #616), onboarding the two held repositories.

## Open items

The 2026-12-03 spike (a throwaway App on `relomy/dk_results`, evidence in `app-spike-2026-12-03.md` in the software_factory wiki attachments; [#614](https://github.com/relomy/software_factory/issues/614)) resolved items 1 and 3 and confirmed the gap in item 5. The operator decided items 2 and 4 to 8 on 2026-12-03 (the spec on [#614](https://github.com/relomy/software_factory/issues/614)). No item is open.

1. **Resolved by the 2026-12-03 spike.** Identity source. `GET /user` with an installation token returns 403 (`Resource not accessible by integration`). `GET /app` with the JWT returns 200 with `slug` and `id`, so the writer login is `<slug>[bot]`. `GET /users/<slug>[bot]` returns the bot user id (type `Bot`).
2. **Decided by the operator, 2026-12-03.** Commit authorship. The spike showed that with the operator's global git identity in place, a commit pushed with the App token is attributed to the operator (`author.login` and `committer.login` both `relomy`): authorship follows the commit identity, not the push credential, and setting author and committer to the bot noreply identity `<id>+<slug>[bot]@users.noreply.github.com` attributed both to `<slug>[bot]`. The operator chose to keep the operator's identity by default: the coordinator sets no author or committer, so commits keep the operator's identity exactly as before, and a pull request is bot-authored while its commits are operator-authored. A later host-side `commitIdentity` setting (`operator` by default, `bot` for the noreply identity, possibly a co-author variant) may change this; it is not built. Commits stay unsigned. (Amended 2026-12-09, see the amending note: the decision stands; host drift briefly broke it.)
3. **Resolved for `dk_results` by the 2026-12-03 spike.** The App's pull request was authored by the bot, the operator approved it (`reviewDecision: APPROVED`), and CI started with no `action_required` (fork-approval policy `first_time_contributors`). `dk_results` has no branch protection, no rulesets and no rules for `main`. Repositories that do have protection, rulesets or required reviews are not yet tested.
4. **Decided 2026-12-03.** A hand-rolled RS256 JWT with `node:crypto` and one `fetch`, as in the spike; no `@octokit/auth-app` and no new dependency.
5. **Decided 2026-12-03.** Token lifetime. Each coordinator process mints its own token; a resume or retry is a new process and mints its own. There is no mid-process refresh: a GitHub call refused with 401 after the token's `expires_at` (one hour) reports "installation token expired" and stops the run. Revisit only if a real run exceeds the hour. **The redaction gap was confirmed by the 2026-12-03 spike and is fixed** by [#644](https://github.com/relomy/software_factory/issues/644) ([PR #646](https://github.com/relomy/software_factory/pull/646)). The installation token is the stateless format `ghs_<appid>_<JWT-like>` (390 characters) containing `.` and `-`, so the `push-output.ts` pattern matches the prefix but leaves a residual after replacement. Exact-value redaction of `FACTORY_WRITER_TOKEN` covers a verbatim leak, but a substring or URL-encoded form would leave part of the token visible. [#644](https://github.com/relomy/software_factory/issues/644) changed the pattern to redact the whole token.
6. **Decided 2026-12-03.** One permanent App, `relomy-factory` (bot `relomy-factory[bot]`), for every repository, installed only on the repositories the factory serves. No installation ID is stored: each run looks up the installation for its repository with the App JWT, and a missing installation fails closed. The spike App is deleted after the migration.
7. **Decided 2026-12-03.** In memory, with env-only delivery (the git header through the environment, `GH_TOKEN` for `gh`); no ephemeral token file. `--writer-token-file` stays only for the per-repo PAT source until the migration finishes, then it is removed.
8. **Decided 2026-12-03: allow the App actor (option A).** Activity-label noise in source repositories. Any `labeled` or `unlabeled` event restarts CI, and the forwarded `Factory dispatch` run in `dk_results` (`pull_request_target`) ended `startup_failure` (run 47093373627) when the App added `agent:in-progress`. Earlier `startup_failure` runs (47016646477, 47081430321) predate the repository Actions policy the operator added on 2026-12-03, which allows `issues` and `pull_request_target` for `factory-dispatch.yml` with actors limited to `relomy`; after it, `relomy`'s run 47083503728 succeeded. The likely cause is that the policy blocks the App as actor; this is unverified. If so, App-written activity labels on pull requests may leave a failed `Factory dispatch` run each time in the source repositories' Actions. The operator adds `relomy-factory[bot]` to the allowed actors of each source repository's Actions policy for `factory-dispatch.yml` (the App never gets Administration, so this is an operator step); the workflow's sender gate then skips the run, which ends grey `skipped`. The activity label write is kept. The live check on `dk_results` confirms it.

## Superseding decision 2026-12-04 (#660)

Supersedes the interim part of open item 7. The migration finished. `--writer-token-file` and the writer token-file source are removed, so the App installation token is the only writer source. `FACTORY_DISPATCH_TOKEN` and the read-only setup PAT are unchanged.

## Superseding note 2026-12-04 (#719)

The forwarded-repo registry named in Context is deleted. A repository the App is installed on whose default branch holds a valid `.factory.json` is served, with every operation ([ADR 0015](0015-served-repositories-are-opted-in-by-app-installation-and-factory-json.md)).

## Amending note 2026-12-05 (#799)

[ADR 0016](0016-factory-runs-execute-as-the-factory-user.md) amends "the operator account's full access" in Consequences: default-branch workflow code runs with the factory user's full access, not the operator's.

## Amending note 2026-12-06 ([#833](https://github.com/relomy/software_factory/issues/833))

The "`writerAccess` stays the single seam" decision now reads: the single seam is `openWriterSession`, which opens the run's writer session. The token reaches its consumers through the session (its token-bound `gh` runner, its git header and its `secrets()` list), not as an environment entry, a runner setting or a `writerToken` parameter. `FACTORY_WRITER_TOKEN` is an attended input read only when the session opens, not an internal consumer. Push-hook and setup-output redaction and the setup-PAT refusal read `secrets()`.

## Amending note 2026-12-06 ([#900](https://github.com/relomy/software_factory/issues/900))

`factory.yml` is moving from this repository to the private `factory_ops` ([spec](https://github.com/relomy/factory_ops/issues/93)). The move is staged, and until a repository is moved over, its requests still run from the workflow here. The owner actor gate moves with the workflow; the latest-label-actor check stays in `scripts/forwarded-request.ts`. Both are unchanged. For a moved repository:

- `FACTORY_DISPATCH_TOKEN` is still an owner PAT, but a new one scoped to `factory_ops`. The old one stays valid for rollback until the move's cleanup revokes it.
- The App settings are repository variables of `factory_ops`. The private key stays an owner-only file on the host, never an Actions secret.
- "Default-branch code" in Consequences covers both the workflow from `factory_ops` and the coordinator from `main` of `software_factory`.

## Amending note 2026-12-09 ([#950](https://github.com/relomy/software_factory/pull/950))

Open item 2 stands: the coordinator sets no author or committer, so factory commits are operator-authored. On 2026-12-08 they were authored with git's auto-derived identity (the account's full name and `user@hostname`) instead. Runs had moved to the `factory` account ([ADR 0016](0016-factory-runs-execute-as-the-factory-user.md)), which had no git identity, so git derived one from the user and host name. The decision did not change; the host did.

The fix is host-side. On 2026-12-09 the operator set the `factory` account's global git config to the operator's `user.name` and `user.email` (not recorded in this repository), and set `user.useConfigOnly true`, so a lost identity fails the commit instead of mis-attributing it.

The Claude Code `Co-Authored-By` trailer is disabled in the coordinator: the factory's Claude command passes `--settings` with blank commit and pull request `attribution`.

Unverified: whether the run sandbox reads the `factory` account's `~/.gitconfig`. The next served-repository run confirms it; if the sandbox cannot read it, `useConfigOnly` makes the commit fail visibly.
