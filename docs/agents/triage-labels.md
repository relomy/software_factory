# Triage labels

The skills use five canonical triage roles. Their configured labels in this repo are identity mappings:

| Role              | Label             | Meaning                                      |
| ----------------- | ----------------- | -------------------------------------------- |
| `needs-triage`    | `needs-triage`    | Maintainer needs to evaluate this ticket     |
| `needs-info`      | `needs-info`      | Waiting on the reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified and ready for an agent run   |
| `ready-for-human` | `ready-for-human` | Requires human implementation                |
| `wontfix`         | `wontfix`         | Will not be actioned                         |

Factory labels such as `needs-human` and `agent:*` have separate readiness and task meanings; they are not triage roles. When a skill names a role, use the corresponding label above.
