# DK Results private Git setup verification

The private setup and local publication gates in [#475](https://github.com/relomy/software_factory/issues/475) passed at factory integration commit `81d6182536f1c2dda866d16a747fea5a2bd0a261`. The full DK Results pytest check failed on three tests at both revisions. That check remains an onboarding blocker for a normal factory run.

The probe ran on macOS arm64 with Seatbelt, Command Line Tools Git, Node 26.13.1, and uv 0.13.10. The starting commit and approved publication head came from [DK Results PR #291](https://github.com/relomy/dk_results/pull/291). Every setup invocation ran `uv sync --locked --all-groups` unchanged.

| Setup invocation                          | DK Results revision                        | Installed `dfs-common` revision            |
| ----------------------------------------- | ------------------------------------------ | ------------------------------------------ |
| Model, initially empty task cache         | `2257f35ec6398e516a65eb6ac2c0ce7a4159af23` | `ea3e2df8fe92189fecf5d6c3259976a3fc787959` |
| Head checks, scratch lock update          | `240244f164eaca704f6f02700967657ca5215ce3` | `7d3430f49e7791580dcb4c218789469114627299` |
| Baseline after the head failed            | `2257f35ec6398e516a65eb6ac2c0ce7a4159af23` | `ea3e2df8fe92189fecf5d6c3259976a3fc787959` |
| Clean publication validation, fresh cache | `2257f35ec6398e516a65eb6ac2c0ce7a4159af23` | `ea3e2df8fe92189fecf5d6c3259976a3fc787959` |

The model, head, and baseline witnesses checked installed distribution metadata and matching prepared refs. The prepared repositories had no remotes, and the model sandbox refused a write to its prepared input. Witnesses in all four sandboxes verified that the grant files were unreadable and that the tested GitHub credential variables and Git authorization headers were absent. A pattern scan of coordinator diagnostics found no fine-grained token or Basic authorization header.

The temporary grant authorized `relomy/dk_results` to read `relomy/dfs-common` using the existing upstream-scoped credential reference. The probe atomically restored the original grant configuration bytes and mode after use. The credential file remained in host storage. Publication started from a clean validation checkout, verified the installed pin after the configured setup command, and updated one ref in a disposable local bare repository to the approved SHA. It used no writer credential or GitHub push. The publisher repository's refs and working tree were unchanged.

## Configured checks

The configured quality command passed at both revisions. Pytest reported 1,631 passed, 3 failed, and 3 xfailed at both revisions. The failures were in `tests/check_pure_move/test_command_line.py`:

- `test_a_test_file_split_into_two_passes`
- `test_a_test_dropped_from_collection_fails`
- `test_a_moved_test_that_now_fails_is_reported_with_the_assertion_diff`

The check output included `FileNotFoundError`. The run attributed the pytest check as pre-existing and the deliberate head-only witness failure as introduced. The local publication was exercised directly as a separate setup gate. The failing pytest check still needs investigation before an attended onboarding run can pass checks.

## Reproduction

The harness and sanitized output are in the operator's private wiki. Reproducing this probe requires access to those attachments, the DK Results checkout, and the upstream read grant.

Use the `issue-475-dk-results-probe-2026-11-27.mjs` harness in the Software Factory wiki attachments alongside the sanitized `issue-475-dk-results-output-2026-11-27.txt`. The harness follows the NBA Sheet live acceptance and independent validation probes. Run `npm run setup` from the factory integration checkout. Prepare a disposable clean DK Results checkout outside the host temporary directory at the approved SHA above, with its canonical SSH origin and no push URL override. Use an account with the existing upstream read grant provisioned as described in [Private Git setup](private-git-setup.md). The probe supplies the temporary consumer entry and refuses to overwrite an existing DK Results entry.

From the factory checkout, set `DK_CHECKOUT` to the disposable source checkout path and run:

```sh
env -i HOME="$HOME" PATH="/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null node "$HOME/.agents/wiki/software_factory/attachments/issue-475-dk-results-probe-2026-11-27.mjs" "$DK_CHECKOUT"
```
