# Live Mac checkout credential probe

After review and merge, an operator can opt in on the trusted manual workflow:

```sh
gh workflow run manual-product-ci.yml --repo relomy/software_factory --ref main -f credential_probe=true -f cancellation_hold=false
```

This command is an invocation plan, not evidence of a runner execution. The input
defaults to false. The main-only gate, action pins, reviewed product pin and
automatic trigger policy are unchanged. Use `cancellation_hold=true` separately
when collecting cancellation/cleanup acceptance evidence.

Preparation records SHA-256 fingerprints and byte lengths of the actual transient
checkout token and its Basic-auth encoding in a mode-0600 file inside the owned
temporary workspace. Only these fingerprints and a random environment marker
cross the existing token-free exec boundary. No token is sent back to an ancestor,
put in arguments, logged, or uploaded. Treat these fingerprints as temporary
diagnostic material; normal workspace cleanup removes them. Unknown cleanup state
retains the workspace under the existing cleanup policy.

When opted in, the supervisor starts the trusted Node probe as the product process
group leader. Before running the existing product shell, it inspects its own and
its supervisor's launch environments with `/bin/ps -E -ww` on macOS. It requires
the expected PID, parent relationship, UID, script path, stable start/command
identity across inspection, and the random launch-environment marker. Missing
processes, unreadable environments, failed commands, truncated command output or
invalid proof fail closed. It rejects the preparation auth variable names and
compares fingerprints against every byte window of the captured output, including
values under unrelated names. Captured process output and inspection errors stay
in memory. The probe emits only `supervisor pass/fail` and `product pass/fail`;
either failure prevents product execution and fails the task.

Scope: the supervisor and opt-in Node product launch environment at inspection
time, for the exact checkout token and Basic-auth encoding used in preparation.
The launcher passes its environment to the existing product shell. macOS can hide
the environment of its protected system shell (observed locally), so this does
not claim direct shell inspection, later descendant inspection, current mutable
environment inspection, ancestor/runner credential isolation, filesystem secrecy,
or coverage of other credential encodings. A local fixture pass does not prove a
live runner pass. Product tests still use the unchanged reviewed pin.

Removal plan: after the operator records a successful live probe and separate
cancellation/cleanup acceptance, remove the workflow input/environment, capture
block, opt-in launcher selection, probe module and its fixtures in a reviewed PR.
Keep the credential scrub/exec boundary and ordinary cleanup verification.
