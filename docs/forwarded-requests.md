# Forwarded requests

A served repository, this one included, forwards a request label by calling the receiver: the
Factory dispatch workflow, `factory.yml`, in `relomy/factory_ops`
([its doc](https://github.com/relomy/factory_ops/blob/main/docs/factory-receiver.md)).
Every
served repository may forward every operation: `implement` and `explore` with the label on an issue, `review` and `update-branch` with
the label on a pull request, each as `agent:<operation>`. A served repository is one the
`relomy-factory` App is installed on whose default branch holds a valid
`.factory.json`
([ADR 0015](adr/0015-served-repositories-are-opted-in-by-app-installation-and-factory-json.md)).
There is no list of repositories or operations: a repository opts in by
installing the App and committing `.factory.json`, and opts out by removing its
`.factory.json`.

The receiver's "Validate the request" step checks only the request's shape, and
that its `FACTORY_CLAUDE_TOKEN_FILE` variable is set. The receiver then
fast-forwards the factory user's `software_factory` checkout
(`scripts/factory-checkout-refresh.ts`) and runs all code from it. There, the
"Prepare the forwarded request" step (`scripts/forwarded-request.ts`) refuses a
`target_repo` that is not a well-formed `<owner>/<repo>` or an unknown
operation. It takes the App settings
from the `FACTORY_APP_*` repository variables, as the coordinator step does.
Whether the repository is served is decided by checks the receiver already
makes, both before any GitHub write: the writer's App token mint fails where
the App is not installed, and the fetched default branch's `.factory.json` is
read and validated. A refused request fails the step and the run, with a
one-line reason in the step summary, for example
`relomy-factory is not installed on relomy/x` or
`relomy/x has no valid .factory.json at <sha>: file is missing`. It posts no
comment and changes no label; GitHub's failed-run email is the notification. If
the fetch of the source's `main` fails, the error says the writer token may lack
access to the repository, without printing the token.

Each served repository has one source checkout on the runner, at the standard
path `~/.local/share/software-factory/checkouts/<owner>/<repo>`, derived from the
runner's home directory and the repository name. There is no variable for it,
and nothing to provision by hand. On the first request the receiver creates it
as an empty `main` whose only remote is the canonical origin
`https://github.com/<owner>/<repo>.git`, with no network call and no credential.
The writer's fetch then fills it and fast-forwards `main`, as on every later
request. A later request refuses a checkout that is not clean, not on `main`, or
whose origin fetch or push URL is anything but the canonical one. Runs still copy
from this checkout into their own run repository. Checkouts made by hand before
the standard path existed are no longer read; they and the repository variables
that named them can be deleted. The step outputs the checkout's path to the
coordinator step, and, when it consumes a label request, the ID of the label
event it consumed as `label_event_id`.

The sender calls `workflow_dispatch` with `ref: main` and these string inputs,
and no others:

| Input            | Required | Value                                                                                                                                                                            |
| ---------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target_repo`    | yes      | The served repository, `<owner>/<repo>`                                                                                                                                          |
| `operation`      | yes      | `implement`, `explore`, `review` or `update-branch`                                                                                                                              |
| `number`         | yes      | The issue number, or for `review` and `update-branch` the pull request number, in `target_repo`                                                                                  |
| `label_event_id` | no       | The ID of the `labeled` [issue event](https://docs.github.com/en/rest/issues/events) for exactly that label; the coordinator also reads its time for the run record's queue wait |

The receiver's job runs only on `refs/heads/main`, and only when `github.actor`
equals `github.repository_owner`, the owner of `relomy/factory_ops`
([`factory.yml` line 42](https://github.com/relomy/factory_ops/blob/80b19a5019ba164e1789a051cede23dbb9abaedc/.github/workflows/factory.yml#L42));
otherwise GitHub skips it. The latest addition or removal of the request label
must also be an addition by `relomy`.
The receiver verifies that the App exchange returned a token for exactly the
source repository and uses that token to consume the label. The receiver
confirms the target is open and is the kind its operation takes: an issue for
`implement` and `explore`, a pull request for `review` and `update-branch`. For
those two it also requires GitHub to report `target_repo` as both the head and base repository, so
a fork or deleted head repository is refused. It checks all of this again
immediately before consuming the label. A request that fails these checks starts
nothing and keeps its label; the job succeeds and its summary says so. The
receiver reads no saved state and never checks out pull request code: it only
fast-forwards the standard checkout's `main`. The coordinator applies its own
[Review eligibility rules](../coordinator/README.md#review-a-factory-pull-request).
A forwarded Review is a workflow dispatch, so a coordinator refusal fails the
job. Forwarded requests queue in the receiver's concurrency group for their
target repository and take the normal coordinator lease: one per repository. A
request whose repository already has a run holding its lease is refused, not
held. Forwarded requests for one repository therefore do not overlap each other,
while requests for different repositories can run at the same time. Admission
refuses a run only for an unresolved record of its own repository, or one whose
repository cannot be read, so a manual or forwarded run for another repository
may start beside a forwarded one.

When a receiver GitHub call fails, the "Prepare the forwarded request" error
names the call (`read issue`, `read pull request`, `read label events` or
`delete label`, or the App stage `installation lookup`, `token
exchange` or `bot lookup`), its HTTP status and GitHub's request ID
(`x-github-request-id`) when GitHub returned one, for example `HTTP status 403;
gh read pull request; request-id=<id>`. Quote the request ID to GitHub Support
to find the request. An HTTP 403 also names the request line and GitHub's own
`message` and `documentation_url`, scrubbed and capped
([writer identity](coordinator/writer-identity.md)). No token, header or other
part of the response body is printed, and no further GitHub call is made.

The Dashboard sender is the [forwarder](forwarder.md).

The receiver creates Dashboard's standard checkout on its first request and
fetches and fast-forwards it before consuming the label. Configure the runner
with Dashboard's Node toolchain.

Install `relomy-factory` on Dashboard. Its forwarded requests use the same App
configuration as DK Results, below, under the
[unattended writer rules](coordinator/writer-identity.md). Add
`relomy-factory[bot]` to the allowed actors of each source repository's
Actions policy for its forwarding workflow, so an App-written activity label
leaves a skipped dispatch run. The App requests permissions per operation:

| Operation       | What needs write access                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `implement`     | Contents: push the branch. Pull requests: the pull request. Issues: labels, reports and locking the issue's conversation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `explore`       | Issues: labels, the report, locking the issue's conversation and, for an architecture review, creating its candidate issues and closing the review issue. It needs only Contents read                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `refresh`       | Nothing: Contents read only, to fetch the factory user's `software_factory` checkout before `scripts/factory-as-user.sh` or the receiver runs a command                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `update-branch` | The same permissions as `review`, no more. Contents: push the merge commit to the pull request branch. Pull requests and Issues: the request label, the comment, and activity labels (`agent:in-progress`, `agent:needs-attention`) on the pull request.                                                                                                                                                                                                                                                                                                                                                                         |
| `review`        | Contents: push fixes to the pull request branch. Pull requests: the request label, comments, body, ready state, activity labels on the reviewed pull request (`agent:needs-attention` included), and one `COMMENT` review holding the inline finding comments (the same Pull requests write permission; a refusal shows as one line in the verdict and never changes the run's end). A review does not lock the pull request, since GitHub refuses the App's comment on a locked one. Issues: still requested (the permission set is shared with `implement`), but not needed for the reviewed pull request's labels or comments |

The App has no Workflows permission, so GitHub rejects a pushed fix that edits
a source repository's workflow files. The Dashboard workflow uses a separate fine-grained
owner credential with Actions write access to `relomy/factory_ops`. GitHub
grants that permission at the repository level, including manual dispatch. Keep
it in a Dashboard Actions secret. The App key stays on the runner.

A Dashboard Review, and the review inside a Dashboard implement run, use the
browser. Provision it once on the runner
([browser validation](coordinator/browser-validation.md#provisioning));
without it the run stops before its first phase.

If preparation fails, fix the reported problem and reapply the label. If the
coordinator refuses the run after the label is consumed, inspect its Actions
summary before requesting the work again.

DK Results uses its own standard checkout, created the same way. Install
`relomy-factory` on DK Results and set the `relomy/factory_ops` repository
variables `FACTORY_APP_CLIENT_ID`, `FACTORY_APP_SLUG` and `FACTORY_APP_KEY_FILE`
to the App's client ID, slug and absolute private key path on the runner.
The receiver mints a token scoped to DK Results to fetch main, check the request
and consume its label. For Implement and Explore, whose label is on an issue,
the token has Contents read and Issues write. For Review and Update branch,
whose label is on a pull request, it also has Pull requests write, which removing a pull request's
label requires. The App's installation already grants that permission. The
coordinator mints a fresh token scoped to DK Results with the operation's
permissions in the table. A missing installation or `.factory.json` refuses the forwarded
request before any GitHub write, as above.
The DK Results sender is the [forwarder](forwarder.md). DK Results has no
browser target, so its Review runs without the browser.
Provision the separate `relomy/factory_ops` Actions write credential in the DK
Results Actions secret `FACTORY_DISPATCH_TOKEN`. Check the runner has `uv`
and the required
[activity labels](coordinator/issue-activity.md#what-the-label-means) in DK Results.
The locked `dfs-common` dependency is public and needs no
[private setup grant](coordinator/private-git-setup.md).

An existing label generates no event when the forwarder goes live. To request
an operation on an already labeled issue or pull request, the owner can manually
dispatch the receiver on
`main` with the `operation`, `target_repo=relomy/dk_results` and the
issue or pull request number. The receiver checks that the latest request label event came
from the owner before it consumes the label. To exercise automatic
forwarding instead, remove and reapply the label after both workflows and
credentials are in place.

## Request labels

Apply `agent:implement` or `agent:explore` to an issue to request Implement or Explore. The [forwarder](forwarder.md) checks the request label because the operator and the writer credential can share an actor. Coordinator writes to `agent:in-progress` never match these requests.

Apply `agent:review` or `agent:update-branch` to an open same-repository pull request to request Review or Update branch. GitHub delivers pull request labels through `pull_request_target`, and issue labels through `issues`. Applying `agent:implement` or `agent:explore` to a pull request starts no factory operation. The forwarder runs from the default branch and sends the receiver only the repository, operation and number. The coordinator verifies any factory marker before starting Review. The factory's two reviews of a pull request differ: the one inside the implement run checks every point of the issue ([ADR 0021](adr/0021-the-implement-reviews-job-is-to-check-the-issue-in-short-turns.md)), and the automatic one (`--review-pr`) and one asked for with `agent:review` look for how the change could break ([ADR 0019](adr/0019-a-pull-request-review-is-prose-then-a-list-then-a-fix.md)). See [GitHub's workflow events](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request_target).

The receiver checks and consumes the label before it calls the coordinator ([Forwarded requests](#forwarded-requests)).

Each consumed label is handled at most once. Reapplying `agent:implement` and
manually dispatching `implement` both route by saved state: first run,
publication recovery, retry, or refusal. Publication recovery keeps its exact
commit guard; an eligible ended run retries from current `main` after archiving
its record. Retry eligibility, the three-run cap and the no-new-input refusal
are described in [run lifecycle](coordinator/run-lifecycle.md#retry). The
Actions summary gives the refusal code and next action. The operator removes a
stale activity label by hand in GitHub. Requests that expire in the queue keep their label. To
re-request, remove the label if present and add it again.

Queued jobs use current label presence. Reapplying a label while the first job is still queued collapses into that job. If an earlier job already consumed the label, a still-queued request can consume the reapplied label, and the request for the reapplication then finds it absent.
