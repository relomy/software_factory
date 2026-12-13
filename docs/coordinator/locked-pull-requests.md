# Pull requests the factory locked before #1002

Until [#1002](https://github.com/relomy/software_factory/pull/1002) (merged 2026-12-13 as `de13d9e4`), a Review locked the conversation of the pull request it reviewed. GitHub then refuses the App's own review comment on that pull request with HTTP 403 ("issue is locked"), and a lock never expires. The factory no longer locks a pull request ([architecture.md](../architecture.md#guards)), but a pull request locked before the fix stays locked until an operator unlocks it.

These are operator steps. Agents do not run them: each unlock is a GitHub write. Run them with your own `gh` login, which can read every served repository. Known cases: relomy/software_factory#986 (unlocked by hand on 2026-12-12) and relomy/dk_dashboard#213 (unlocked by hand on 2026-12-10).

## 1. List the locked pull requests

List every locked pull request, open or closed, in the repositories the factory serves. Served repositories are those the `relomy-factory` App is installed on ([ADR 0015](../adr/0015-served-repositories-are-opted-in-by-app-installation-and-factory-json.md)). Searching the owner covers them all:

```sh
gh search prs --owner relomy --locked --limit 200 \
  --json repository,number,state,url \
  --jq '.[] | "\(.repository.nameWithOwner)#\(.number) \(.state) \(.url)"'
```

An empty list means there is nothing to unlock.

## 2. Keep only the ones the factory locked

A locked pull request is the factory's when either check below holds for it. Do not decide by the pull request's author: a Review also locked pull requests that humans opened, and the App authored pull requests that a human may have locked.

- **The factory run marker.** The body carries `<!-- software-factory-run:`, so a factory run published it:

  ```sh
  gh pr view <number> --repo <owner/name> --json body \
    --jq '.body | contains("<!-- software-factory-run:")'
  ```

- **The bot locked it.** The timeline's `locked` event names `relomy-factory[bot]` as its actor:

  ```sh
  gh api "repos/<owner/name>/issues/<number>/timeline" --paginate \
    --jq '.[] | select(.event == "locked") | "\(.actor.login) \(.created_at)"'
  ```

A pull request that only matches the marker check was published by the factory, but the bot may not have locked it. Unlock it only if the timeline shows no human lock you want to keep. A lock by any other actor is a human's decision. Leave it alone.

## 3. Unlock each one

```sh
gh api --method DELETE "repos/<owner/name>/issues/<number>/lock"
```

GitHub's issue endpoint serves pull requests, so this removes the pull request's lock. It answers 204 with no body.

## 4. Confirm

```sh
gh api "repos/<owner/name>/issues/<number>" --jq .locked
```

It prints `false`. Reapply `agent:review` for any review that was refused or failed with the 403.
