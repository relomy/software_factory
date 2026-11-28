# Private Git setup for sandbox runs

The coordinator can prepare Git dependencies from a checkout's tracked `uv.lock` before opening its model, checks or baseline sandbox. The operator configures which package may use a private Git upstream. The lockfile selects the full commit SHA, so a reviewed update within the same upstream can use the existing grant. Other packages use ordinary setup resolution.

## Provision

Create `~/.config/software-factory/setup-git` with mode `0700` for the account running the coordinator. Put `grants.json` in that directory with mode `0600`. Use lowercase canonical GitHub `owner/repo` keys for the consuming repository and upstream. The coordinator identifies the consuming repository from the original source repository's `origin`.

```json
{
  "relomy/nba_sheet": {
    "dfs-common": {
      "upstream": "relomy/dfs-common",
      "credential": "nba-sheet-dfs-common"
    }
  }
}
```

Create a fine-grained GitHub token scoped to the single upstream repository with **Contents: Read-only** and an expiration. Use a dedicated token for setup, separate from the writer and `gh` login. Save its value to `nba-sheet-dfs-common.token` in the grant directory with mode `0600`. Keep the grants directory outside task mounts, Git worktrees, PATH directories and temporary directories. Supply the token through the operator's private provisioning channel.

The coordinator uses the token only for a host fetch from the approved HTTPS upstream. Git's ambient credential helpers, configuration and redirects are disabled for the fetch. Each successful preparation records the verified SHA in a bare repository under the run's setup input directory. The sandbox mounts that directory read-only, outside the shared writable uv cache. The existing setup command receives a local URL rewrite for that invocation and uv continues to read the unchanged lockfile.

The coordinator checks that the setup token differs from the active writer token, including a writer token supplied through a file. Prepared inputs are removed after sandbox close, including when setup fails.

## Rotate or restore

Issue and approve a replacement with the same repository and read permissions. Replace the `.token` file atomically with an owner-only regular file, then verify a factory setup and revoke the old token. A failed fetch identifies the consumer and approved upstream. Check file ownership and mode, expiry, organization approval, repository access and whether the locked SHA is available upstream. An upstream change requires updating the grant before the revised checkout can use private setup.

## Troubleshoot an ordinary uv Git fetch

If ordinary setup fails to fetch a GitHub dependency and the coordinator can identify its upstream, the run summary names the repository and prompts you to check the setup grant configuration if it is private. Check that `setup-git/grants.json` contains the source repository's canonical `owner/repo` key and an entry for the package name in `uv.lock` with the named upstream. For a public upstream, check that the repository is reachable and still contains the locked commit.
