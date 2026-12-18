# Triage labels

The skills use five canonical triage roles. Their configured labels in this repo are identity mappings:

| Role              | Label             | Meaning                                      |
| ----------------- | ----------------- | -------------------------------------------- |
| `needs-triage`    | `needs-triage`    | Maintainer needs to evaluate this ticket     |
| `needs-info`      | `needs-info`      | Waiting on the reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified and ready for an agent run   |
| `ready-for-human` | `ready-for-human` | Requires human implementation                |
| `wontfix`         | `wontfix`         | Will not be actioned                         |

Onboarding also ensures two labels beside these:

| Label            | Meaning                                                                                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs-decision` | The owner decides, closes as completed, or rewrites the issue                                                                                                                                                                                                                                                                           |
| `parked`         | Not now: the owner has not ruled the issue out but does not want it now. Nothing external blocks it. It stays open and no one works on it until the owner asks. It replaces `needs-decision` on a parked issue; to bring it back, remove `parked` and add the label the issue should carry, such as `needs-triage` or `ready-for-agent` |

`parked` is not a triage role.

Factory labels such as `needs-human` and `agent:*` have separate task meanings; they are not triage roles. When a skill names a role, use the corresponding label above.
