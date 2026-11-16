# Provider acceptance evidence — 2026-11-16

These bounded actual runs used Claude Code 2.1.322, Sandcastle 0.14.0 and
Node v26.13.1 on macOS. The earlier runs used a dirty checkout on base
`5859acf4ac9e4e179ce428b96d0029d1403a31c8`; these are not claims of
execution on an immutable final commit. The task run recorded harness source
head `9d0a418b1e3c02e32280e2341263b94453260d3d`. The dirty run revisions
and final changes have not been established as identical. The successful Explore
deadline run used clean factory commit
`8d311959a418aa35c2c89783f72c398347ab7320`.

| Scenario                | Observed outcome                                                                                            | Limit                                                           |
| ----------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Explore tool and repair | Actual Haiku 5.5 Bash witness and same-session repair after induced missing result                          | Before cleanup decision; no whole-tree termination proof        |
| Task workflow           | Actual Haiku 5.5 implementation, correction, review and checks completed                                    | First check failure was injected; no external publication       |
| Engine interruption     | Native Bash request witness triggered interruption; expected failed implementation and lease reuse observed | Resolved model unproven; request is not proof Bash completed    |
| Explore deadline        | Native Bash request preceded deadline termination; close returned and lease reuse passed                    | Resolved model and successful Bash completion unproven          |
| Invalid authentication  | Actual invalid bearer rejected                                                                              | Unavailable-model and ordinary transport scenarios remain unrun |

Successful close is best effort under [ADR 0008](../adr/0008-native-cleanup.md):
detached descendants can survive and session capture or deletion can race a
writer. Actual close failures and timeouts retain exclusion. These observations
do not establish full provider acceptance or close any issues.
