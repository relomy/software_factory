# 0008: Accept best-effort native cleanup

## Context

Sandcastle 0.14.0 closes the tracked process group, but a detached descendant can
survive. Its private session capture and deletion can race such a writer. The
original strong all-descendants termination and deletion-order guarantee has not
been demonstrated. The observed survivor did not establish prevalence or harm.

## Decision

Accept best-effort native process-group cleanup for both providers. A successful
close permits normal completion and lease release; it is not proof that every
descendant stopped or that session capture is a final consistent snapshot. Actual
close failures and timeouts remain sticky and retain exclusion, work and evidence.
Explore publication remains gated on cleanup. Personal sessions remain protected.
We accept the residual detached-child and session snapshot races without adding a
supervisor or stronger deletion-order guarantee.

## Consequences

An escaped process can continue with its sandbox grants and interfere with later
work. Operators must inspect actual cleanup failures before manual recovery. This
decision revises the original acceptance criterion; it does not satisfy it.
