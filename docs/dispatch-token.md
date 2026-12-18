# Dispatch token

Every source repository's `FACTORY_DISPATCH_TOKEN` holds the same value: one
fine-grained owner token whose only access is Actions write on
`relomy/factory_ops`, so per-repository tokens would have identical scope
(ADR 0013 keeps this secret an owner token). It lives in
`~/.config/software-factory/dispatch-token` with mode 0600.

To create it, open
<https://github.com/settings/personal-access-tokens/new>, choose resource owner
`relomy`, repository access "Only select repositories" with
`relomy/factory_ops`, and repository permission Actions: read and write.
Choose **No expiration**: a fine-grained owner token on a personal account may
be non-expiring, and its only access is starting that repository's workflows.
Generate the token, then save it without echoing it to the terminal or shell
history, for example:

```sh
mkdir -p ~/.config/software-factory
install -m 600 /dev/null ~/.config/software-factory/dispatch-token
pbpaste > ~/.config/software-factory/dispatch-token
```

Fix mode (`npm run onboard -- <owner/repo>`) sets the secret where it is
missing, and also re-sets it when it replaces a forwarder that differs from the
template: the template dispatches `relomy/factory_ops`, which an old
repository's token cannot reach. It opens the replacement pull request first
and re-sets the secret on that one repository only if the pull request opened.
It reads the token file before any write, so an unusable file stops it with
nothing written. The secret is written when the pull request opens, not when it
merges, so until the operator merges, the old forwarder fails with the new token
and a request label applied then is not forwarded; merge straight after the run
and re-apply the label if it was missed. A failed secret write after the pull
request opened is reported blocked, and a second run does not retry it.

To rotate it, after a suspected leak or as a deliberate rotation, regenerate
the token on its settings page
(<https://github.com/settings/personal-access-tokens>) and overwrite the file
the same way; the mode stays 0600. Then re-set the secret on every onboarded
repository, because `npm run onboard -- <owner/repo>` sets it only where it is
missing or where it replaces a differing forwarder:

```sh
npm run onboard -- --refresh-secrets
```

The command lists the operator's own non-archived repositories with the
operator's `gh` and assesses each as the [onboarding check](onboarding.md) does, to find the served
ones: the App installed and a valid `.factory.json` on the default branch.
Every App installation token is scoped to one repository, so the App does not
list its installation's repositories. On each served repository that has a
forwarder file, the operator's `gh` re-sets `FACTORY_DISPATCH_TOKEN` from the
token file, the value on stdin; a forwarder that differs from the template
still dispatches with the secret, so it is re-set too, and the forwarder's fix
hint is kept. A served repository without a forwarder is listed as not
onboarded, with the fix hint, and its secret is left alone; an empty repository
has no `.factory.json`, so it is not served, and every other unserved
repository is left out of the report. A missing or group- or world-readable
token file, or App settings or an App key that cannot be read, stops the
command with an explanation before any repository is listed. Any other failure
is one repository's: a failing installation lookup or read is listed as blocked
on that repository, and the command goes on with the rest. The command exits
non-zero when anything is blocked; `--json` prints the report as JSON.
