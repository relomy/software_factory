# Prepare setup inputs on the host

**Status** Accepted for setup input ownership and credential handling.

Target repositories select the resources they need for setup, and the operator grants the coordinator scoped access to prepare them on the host. Model, checks, baseline and publication setup consume the prepared inputs with credentials confined to the host fetch, because even a fixed setup command can execute code or read a lockfile from a model-authored checkout. For private Git, the operator approves the dependency upstream for each consuming repository and the checkout's lockfile selects the exact commit.

## Proof of the proposed Git handoff

The [cold-cache proof](https://github.com/relomy/software_factory/issues/472) used NBA Sheet's onboarding checkout at `33038d25b02c29565d1b99ead4e49d93a4627124` and its CI-pinned uv `0.13.5` on macOS arm64. The task started with zero entries in its isolated `UV_CACHE_DIR` and no project virtual environment. Trusted host preparation fetched the locked commit from an existing local checkout of `dfs-common` into a fresh bare repository with no remotes. This preparation needed no credentials. Setup ran with an allowlisted environment, an empty home directory, and system and global Git configuration disabled.

Seatbelt denied writes to the bare repository. A write probe exited `1` with `Operation not permitted`. A setup-scoped Git `url.<file URL>.insteadOf` entry matched the locked upstream. The unchanged `uv sync --locked --all-groups` command exited `0`. Git traced `git-upload-pack` against the local bare repository, and the installed `dfs-common` distribution's `direct_url.json` retained the original upstream and recorded `5dce677237fae56617c7da223f0a2764a1845efe`, which matched both the prepared ref and the unchanged lockfile.

A second run with the factory host's uv `0.13.10` used another empty cache and a fresh virtual environment and produced the same result. The coordinator now prepares these inputs for sandbox setup and independent publication validation. The [private Git setup guide](../coordinator/private-git-setup.md) describes operator grant provisioning and the prepared input lifetime.

## Amendment: Explore runs setup

Explore now loads `.factory.json` setup at its starting revision and passes it to the runner, so its model sandbox is prepared through the same host fetch as Implement's. Explore still runs no check commands. An Explore run never fails because of setup: it degrades to reading the code only, and its limitations say why. This covers a setup command that fails, a host that cannot prepare the inputs (the fetch, a missing grant or credentials), and a `.factory.json` that is present but unusable (invalid JSON, an unknown field, bad checks), which runs with no setup. Only a missing `.factory.json`, or one with no setup, is silent: Explore behaves as before. A failed setup command is also named in `checksNotRun`; the other notes carry no host paths, credential details or config contents. An abort or interrupt still ends the run. A degraded run discards its failed runner and task workspace and reads in a fresh one without setup.
