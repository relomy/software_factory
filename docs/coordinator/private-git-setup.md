# Private Git setup

The coordinator can prepare Git dependencies from a checkout's tracked `uv.lock` before model, checks, baseline and independent publication validation setup. The operator configures which package may use a private Git upstream. The lockfile selects the full commit SHA, so a reviewed update within the same upstream can use the existing grant. Other packages use ordinary setup resolution, including locked URLs that share a prefix with a prepared origin.

## Provision

Create `~/.config/software-factory/setup-git` with mode `0700` for the factory user, which runs the coordinator ([ADR 0016](../adr/0016-factory-runs-execute-as-the-factory-user.md)). Put `grants.json` in that directory with mode `0600`. Use lowercase canonical GitHub `owner/repo` keys for the consuming repository and upstream. The coordinator identifies the consuming repository from the original source repository's `origin`.

```json
{
  "example/app": {
    "private-lib": {
      "upstream": "example/private-lib",
      "credential": "app-private-lib"
    }
  }
}
```

A public dependency needs no grant; `relomy/dfs-common` is public. A revoked or invalid token makes setup fail even when the dependency is public, because Git does not fall back to anonymous access, so remove a grant before revoking its token.

Create a fine-grained GitHub token scoped to the single upstream repository with **Contents: Read-only** and an expiration. Use a token for setup that is separate from the writer and `gh` login.

By default, give each consuming repository its own token. The operator may instead deliberately share one read token across several served repositories that use the same upstream. In that case each consumer's grant entry names the same `credential`, and there is one `.token` file. For example, two consumers can share the `private-lib-read` credential:

```json
{
  "example/app-one": {
    "private-lib": {
      "upstream": "example/private-lib",
      "credential": "private-lib-read"
    }
  },
  "example/app-two": {
    "private-lib": {
      "upstream": "example/private-lib",
      "credential": "private-lib-read"
    }
  }
}
```

Name a shared credential after the upstream rather than after one consumer, as `private-lib-read` does above.

Rotating or revoking a shared token breaks every repository that uses it at once, so rotate it for all of its consumers together. Do not share a token where one consumer must be revocable on its own.

Save the token's value to `app-private-lib.token` in the grant directory with mode `0600`. Keep the grants directory outside task mounts, Git worktrees, PATH directories and temporary directories. Supply the token through the operator's private provisioning channel.

The coordinator uses the token only for a host fetch from the approved HTTPS upstream. Git's ambient credential helpers, configuration and redirects are disabled for the fetch. Approved lock entries use `https://github.com/owner/repo` with an optional `.git` suffix and a full commit SHA in the fragment. GitHub owner and repository names are matched case-insensitively against the grant. Setup uses the URL spelling from the lock entry with the scheme and host normalized. Unsupported spellings such as an SSH URL or a trailing slash fail during preparation.

Each successful preparation records the verified SHA in a temporary bare repository. The sandbox mounts the prepared repositories and their Git config read-only, outside the shared writable uv cache. The existing setup command receives the generated Git config for that invocation and uv continues to read the unchanged lockfile.

Independent publication validation prepares fresh inputs from the approved commit in its own temporary validation directory. The setup command and configured pre-push hook run in the validation sandbox. The coordinator removes the temporary inputs during cleanup after validation, including on failure. Model, checks and baseline inputs are likewise removed after sandbox close, including when setup fails. The coordinator checks that the setup token differs from the active writer token, including an unattended GitHub App installation token. Both credentials stay on the host.

## Rotate or restore

Issue and approve a replacement with the same repository and read permissions. Replace the `.token` file atomically with an owner-only regular file, then verify a factory setup and revoke the old token. A failed fetch identifies the consumer and approved upstream. Check file ownership and mode, expiry, organization approval, repository access and whether the locked SHA is available upstream. An upstream change requires updating the grant before the revised checkout can use private setup.

## Troubleshoot an ordinary uv Git fetch

If ordinary setup fails to fetch a GitHub dependency and the coordinator can identify its upstream, the run summary names the repository and prompts you to check the setup grant configuration if it is private. Check that `setup-git/grants.json` contains the source repository's canonical `owner/repo` key and an entry for the package name in `uv.lock` with the named upstream. For a public upstream, check that the repository is reachable and still contains the locked commit.
