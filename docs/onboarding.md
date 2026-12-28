# Onboarding

Onboarding a source repository is installing the `relomy-factory` App on it,
then running one command: `npm run onboard -- <owner/repo>`, run by the operator from their
own account. `scripts/factory-as-user.sh` refuses `onboard`. The command needs
a valid `.factory.json` on the default branch, which it never writes, and the
shared [dispatch token file](dispatch-token.md), created once for every
repository.

The command does not set the repository's GitHub settings: apply them by hand,
from [the settings guide](https://github.com/relomy/factory_ops/blob/main/docs/github-repo-settings.md)
(in the private `factory_ops` repository, so the link needs access).

`npm run onboard -- <owner/repo>` fixes what is missing or drifted among the
factory's labels, the dispatch secret and the forwarder, after the same
assessment as the check below, and marks each piece it changed as fixed. The App
installation token ensures the factory's labels (the five `agent:*` request
labels, the triage labels `needs-triage`, `needs-info`, `ready-for-agent`, `needs-decision` and
`parked`, and the `architecture` topic label; one table in `scripts/onboard/labels.ts`): it creates a
missing label with the table's colour and description, and updates the colour
and description of one that differs. It never renames or deletes a label and
never touches one outside the table, so re-running the command is how a new or
changed label reaches an onboarded repository. Updating a label needs the same
Issues write grant as creating one. The operator's `gh` sets
`FACTORY_DISPATCH_TOKEN` from the shared [dispatch token file](dispatch-token.md),
passing the value on stdin, never in
argv, and never printing it. When the secret is missing, the token file is
read before any write: a missing, empty or group- or world-readable file blocks
the secret with an explanation and stops the command with nothing written, no
label and no pull request. For a missing
or differing [forwarder](forwarder.md), the operator's `gh` commits the template
to the branch `factory/onboard-forwarder` through GitHub's contents API, so the
operator is the commit's author and committer, and the App installation token,
with Pull requests write only, opens the pull request, so the operator is
notified. The App has no Workflows permission, so no App write touches
`.github/workflows/`. Committing a workflow file needs the `workflow` scope on
the operator's `gh` (`gh auth refresh -s workflow`). A branch an earlier run
left is reused. When its history lacks the default branch's head, as after a
squash merge, the command adds a commit with both histories as parents, whose
tree is the head's with the template, and moves the branch forward without
force, so the pull request's diff is the forwarder change alone. While the
onboarding pull request is open, the forwarder is
reported missing with a link to it, and nothing is written. Merge it to finish.
A second run changes nothing. The preconditions are the check's: a missing
installation or `.factory.json` stops the command before any write, and is
reported blocked with its hint, since only the operator can fix it. The command
exits non-zero when anything is blocked; an open onboarding pull request is
not a failure.

`npm run onboard -- <owner/repo> --check` reports, read-only, whether a source
repository has each onboarding piece: the `relomy-factory` installation, a valid
`.factory.json` on its default branch, the factory's labels (missing ones, and
each label whose colour or description differs from the table, by name; colour
is compared without case or a leading `#`), the `FACTORY_DISPATCH_TOKEN` secret
(by name; GitHub never returns its value) and a
forwarder identical to the template. Each
piece is present, missing or blocked, with a fix hint. A missing installation or
`.factory.json` stops the check before anything else is read, and so does a
read that fails, which blocks the piece it was for. The command reads
the App settings from `relomy/software_factory`'s `FACTORY_APP_*` repository
variables with the operator's `gh`, looks up the installation through the
writer's App token minting, and
exits non-zero when anything is missing or blocked. `--json` prints the report as
JSON for scripts.

Both modes also check the repository's Actions policies, and neither ever
edits one (only fix mode creates one, below). The operator's `gh` reads them
(`GET /repos/<owner>/<repo>/actions/policies`, then each policy by id).
An active policy whose workflow paths take in the forwarder blocks the piece
when its event list leaves out one of the template's events (`issues`,
`pull_request_target`), or its actor list leaves out the App (its installation,
or the App itself) or the operator (as a user). A policy that is disabled or in
evaluate mode, or one for other workflows, blocks nothing. The hint links each
blocking policy's own settings page, as GitHub's API links it
(`https://github.com/<owner>/<repo>/settings/actions/rules/<id>`); fix the
policy there, or through the API (the operator's `gh` can create one with `POST /repos/<owner>/<repo>/actions/policies`, which the hint prints as a ready command).

An active policy that restricts the forwarder and whose workflow paths are
anything but the forwarder's own (`~ALL`, none, or a pattern such as
`.github/workflows/*.yml`) restricts the repository's other workflows too.
The row then carries a warning naming the policy, and its hint links it, to
scope its workflow path to the forwarder. The warning does not change the
row's status or the exit code: the forwarder still works, and onboarding cannot
judge the other workflows.

A private repository needs no policy, so only a blocking one is reported. For a
public repository (read from `repos/<owner>/<repo>`), the row is also missing
unless an active policy for the forwarder allows `pull_request_target`. The
row names each policy meant for the forwarder (its workflow paths take in the
forwarder, or it allows `pull_request_target`) and why it does not qualify: it
is disabled or in evaluate mode, it leaves out one of the template's events,
the App or the operator, or its workflow paths leave out the forwarder. The
hint then links each one's settings page, to fix it there; with no such policy,
it links the Actions settings. Both hints name the policy
`factory-dispatch: allow pull_request_target` and print a `gh api --method POST
repos/<owner>/<repo>/actions/policies --input -` command with its JSON body (the
template's events, the forwarder's path, no actor rule). `--check` exits non-zero
on the missing row. Fix mode creates that policy, through the operator's `gh`,
only when no policy is meant for the forwarder; with one that does not qualify,
or a blocking one, it writes nothing and reports the row blocked.
