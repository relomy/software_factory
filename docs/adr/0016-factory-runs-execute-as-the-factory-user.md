# 0016: Factory runs execute as the factory user

Status: accepted 2026-12-05 (spec [#798](https://github.com/relomy/software_factory/issues/798), under [#741](https://github.com/relomy/software_factory/issues/741)). Supersedes [ADR 0009](0009-github-requests-operations-coordinator-decides.md)'s choice of account and amends [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md)'s "operator account's full access" wording.

## Context

[ADR 0009](0009-github-requests-operations-coordinator-decides.md) put the factory's self-hosted runner, model logins, state directory and credentials on the operator's own macOS account, and [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md) kept that. Factory code, and the default-branch workflow code it runs, therefore reach the operator's personal credentials, sessions and files, and factory host changes land on the operator's own tools. On 2026-12-05 a manual run with no writer credential published with the operator's personal `gh` login. The operator's home folder was also readable by the `staff` group, which includes the dedicated `factory` account that already existed but was never provisioned.

## Decision

Every factory run, workflow or manual, executes as the **factory user** (see [GLOSSARY.md](../../GLOSSARY.md)), a dedicated macOS account that holds the factory's credentials and none of the operator's.

- **The threat model is one-way.** The move protects the operator from the factory: model-run code and factory tools must not reach the operator's files or credentials. The operator stays an administrator and can read the factory user. Two-way isolation is out of scope.
- **The operator's home folder is closed to the factory user** (mode 700, no granting ACL, other `staff`-readable places swept), and the factory user's home is mode 700. Run evidence is read through a narrow sudo rule, not a shared group.
- **Logins and credentials move to the factory user.** It gets fresh Claude and Codex logins, and receives the App key, the setup-git tokens, the Langfuse env file and the dispatch token. The old logins are revoked at their providers; deleting a file does not revoke a token. The operator keeps a copy of the App key and a dispatch token for onboarding (see the 2026-12-20 amendment).
- **The factory user's only GitHub identity is the App.** It has no `gh` login and no writer PAT. Every run is unattended and mints an App installation token, including a local `workflow_dispatch` of `factory.yml`. In a factory run, a GitHub read that does not use the minted token is a bug to fix, not a reason to add a PAT.
- **Runs start through a wrapper.** The operator starts a coordinator command as the factory user, from the factory user's own checkout of `owner/repo` and never from an operator worktree, under a NOPASSWD sudoers rule that lets only the operator account run commands as the factory user.
- **The product runner is a LaunchDaemon** with the factory user's `UserName` and `SessionCreate=true`, built by the same installer pattern as `cirunner`'s runner. Nothing may depend on a login keychain.
- **The cutover is staged, and each step waits for the one before it:** provision the factory user; run a manual live gate as the factory user; move the runner; remove the factory credentials from the operator account, except the dispatch token and App key copy that onboarding reads (see "Operator-account items that are not factory credentials"). Until the last step, rollback means unloading the factory user's runner and reloading the operator's, which is unloaded and disabled, not deleted. The last step waits until the factory user's runner has served a real label-triggered run.

### Why `cirunner` stays credential-free

The boundary is between the credential-free CI runner and the credentialed model account. [ADR 0009](0009-github-requests-operations-coordinator-decides.md) kept factory jobs off `cirunner` for that reason, and that holds. Handing factory jobs to `cirunner` would reverse the boundary, so the credentials go to the factory user, a separate account, and `cirunner` keeps none.

### Operator-account items that are not factory credentials

These stay on the operator account and are not factory runs:

- factory_ops' scheduler LaunchAgent (factory_ops #18). It files requests.
- The operator's own logins, including their `gh` login and personal Claude and Codex sessions.
- Onboarding (`npm run onboard`), an operator action. It reads two credentials from the operator account: the dispatch token (for the dispatch secret and `--refresh-secrets`) and a copy of the App key (to mint installation tokens for the labels and the onboarding pull request).

## Consequences

- "Workflow code from the default branch runs with the operator account's full access" ([ADR 0009](0009-github-requests-operations-coordinator-decides.md), [ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md)) becomes the factory user's full access. The single trusted operator and key still bound that trust.
- The `gh-fallback` and `explicit-credential` writer identities cannot occur as the factory user.
- The state directory, Codex home, setup-git grants and forwarded checkouts derive from the running user's home and resolve under the factory user unchanged. The factory user starts with a fresh state directory; the operator's stays as a read-only archive.
- The factory user uses the shared, read-only `/opt/homebrew` tools; the operator does every install and upgrade.
- The account-creation script lives in factory_ops only.

## Amending note 2026-12-06 ([#900](https://github.com/relomy/software_factory/issues/900))

The factory receiver (`factory.yml`) and the product runner are moving from `software_factory` to the private `factory_ops` ([spec](https://github.com/relomy/factory_ops/issues/93)). The move is staged, and until it reaches a repository, that repository's requests still run from `software_factory`.

- The factory user's runner is registered once, on `factory_ops`, and never first on `software_factory`. That registration is cutover step 3 ("move the runner"), tracked by [relomy/factory_ops#99](https://github.com/relomy/factory_ops/issues/99), which replaces [#802](https://github.com/relomy/software_factory/issues/802) for the split. Provisioning and the manual live gate ([#801](https://github.com/relomy/software_factory/issues/801)) still come first.
- The operator's old runner and the old `factory.yml` stay on `software_factory` until the move's cleanup. The operator's old runner stays loaded until `software_factory`'s own forwarder passes its live gate, then is unloaded and disabled. Rolling back before then also means pointing the forwarders back at `software_factory`. Rollback is not supported after that cleanup.

## Amending note 2026-12-06 ([#932](https://github.com/relomy/software_factory/issues/932))

A private repository that sets `FACTORY_FORWARDER_RUNS_ON` runs its forwarder on its CI runner; see [ADR 0018](0018-a-repository-variable-chooses-the-forwarders-runner.md).

## Amending note 2026-12-20 ([#828](https://github.com/relomy/software_factory/issues/828))

Onboarding stays an operator command, `npm run onboard`, run from the operator's own account. `scripts/factory-as-user.sh` refuses `onboard` before it runs anything. The earlier plan to split onboarding by identity, with the factory user doing the routine steps through the App token, is dropped.

- The App cannot hold the Secrets, Workflows or Administration permissions ([ADR 0013](0013-github-app-installation-token-as-the-writer-identity.md)), so the operator has to run part of onboarding every time anyway.
- This ADR's threat model is one-way: it protects the operator from code the factory runs. A command the operator runs from their own account, with their own copy of the App key, gives factory code no reach into that account.
- Splitting would only delete that key copy, and the operator's own `gh` login already has more power over these repositories than the App key does.
- The rule that a read without the minted token is a bug applies to factory runs only. No App permission is added, and the factory user gets no `gh` login or PAT.
