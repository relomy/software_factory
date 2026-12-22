# 0022: The target repository's pinned toolchain is authoritative

Status: accepted 2026-12-21 ([#1312](https://github.com/relomy/software_factory/issues/1312)).

## Context

A target repository pins the tools it runs with: Playwright in its lockfile, uv (`required-version` in `pyproject.toml` or `uv.toml`), Python, and Node, pnpm or the .NET SDK. The factory supplies its own copies at versions the repository did not choose, and nothing checks that they match.

[#1312](https://github.com/relomy/software_factory/issues/1312) is the worked example. The coordinator's browser tools pin Playwright 1.65.1 (Chromium build 1255). relomy/factory_ops pins 1.66.0, which needs build 1259, so its own `dashboard:shots` and `test:browser` failed in factory runs. On 2026-12-21, in the run for factory_ops PR #260, the implement session had no browser and the review could not run the issue's acceptance command, yet reported that it found no problems that should block the merge. The code was fine; the environment was the gap, and the run reported it as "couldn't confirm" instead of failing.

[#953](https://github.com/relomy/software_factory/issues/953) already plans host-filled, read-only dependency caches ([ADR 0011](0011-prepare-setup-inputs-on-the-host.md)). uv has the same shape: the sandbox or host uv may differ from the one a repository expects.

Python is where the rule bites next. On 2026-12-20, while tracing dk_results #441 (Python 3.14), it was found that sandboxes cannot see uv-downloaded Pythons and fall back to Homebrew's. A uv and Python issue is to be filed.

## Decision

1. **The repository's pins win.** The factory provisions the version the target repository pins: Playwright browsers, uv and Python, and by extension Node, pnpm and the .NET SDK.
2. **Provisioned tools are cached by version in a host-side directory,** side by side, so one host serves repositories with different pins. They move into the host-filled caches of [#953](https://github.com/relomy/software_factory/issues/953) when those land.
3. **Preflight before a phase that needs a tool.** The coordinator launches or runs the repository's own pinned tool (for example Chromium through the repository's `playwright` package, or `uv --version` against its `required-version`).
4. **A repository that pins nothing gets the factory's own default version,** and the preflight still runs.
5. **A failed preflight stops the run** with an environment error naming the wanted and the available versions. The run never continues to a degraded result that passes quietly.

6. **Python provisioning is deferred.** [#1315](https://github.com/relomy/software_factory/issues/1315) provisions uv only. A prototype showed the sandbox's private, empty `HOME` hides the operator's managed Pythons, so uv uses the host's Python when it satisfies `requires-python` and downloads one into the sandbox otherwise; the earlier suspicion that the home denial hid them was wrong. The uv mismatch was the failure seen on a real repository, and the host's Python has satisfied every pinned repository so far. Provisioning Python needs its own read-only, version-keyed directory with `UV_PYTHON_INSTALL_DIR` and `UV_PYTHON_DOWNLOADS=never`, and it is taken up when a repository's Python pin the host cannot meet is observed.

## Alternatives rejected

- **Per-run prompt instructions to compare versions.** A workaround that depends on the model noticing; #1312's review did not.
- **Target repositories override `executablePath` or pin to the factory's versions.** The coupling runs in the wrong direction: every repository would track the factory.
- **The factory bumps its own pin.** It moves the drift to the next bump; it does not remove it.

## Consequences

- #1312 implements this for Playwright; a uv and Python issue is still to be filed. Pnpm, Node and the .NET SDK follow the same rule when they need it.
- Hosts hold several tool versions at once, so the version-keyed caches need retention ([#1134](https://github.com/relomy/software_factory/issues/1134)) and sizing that accounts for shared APFS clones (see the 2026-12-16 note on #953).
- Provisioning a version is a host-side fetch from the repository's lockfile at the starting commit, never from a model-authored branch ([ADR 0011](0011-prepare-setup-inputs-on-the-host.md)).
- Some runs that used to continue now stop with an environment error. That is intended: a missing tool is a failure of the run, not a finding about the code.
- Offline hosts or unavailable versions fail the preflight until the operator provisions the version.
