# Triage labels

The skills use five canonical triage roles. Their configured labels in this repo are identity mappings:

| Role              | Label             | Meaning                                      |
| ----------------- | ----------------- | -------------------------------------------- |
| `needs-triage`    | `needs-triage`    | Maintainer needs to evaluate this ticket     |
| `needs-info`      | `needs-info`      | Waiting on the reporter for more information |
| `ready-for-agent` | `ready-for-agent` | Fully specified and ready for an agent run   |
| `ready-for-human` | `ready-for-human` | Requires human implementation                |
| `wontfix`         | `wontfix`         | Will not be actioned                         |

Onboarding also ensures three labels beside these:

| Label            | Meaning                                                                                                                                                                                                                                                                                                                                 |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `needs-decision` | The owner decides, closes as completed, or rewrites the issue                                                                                                                                                                                                                                                                           |
| `parked`         | Not now: the owner has not ruled the issue out but does not want it now. Nothing external blocks it. It stays open and no one works on it until the owner asks. It replaces `needs-decision` on a parked issue; to bring it back, remove `parked` and add the label the issue should carry, such as `needs-triage` or `ready-for-agent` |
| `architecture`   | A topic label, not a job label: an architecture review or proposal. Every served repo has it, the host puts it on each candidate it files, and the owner puts it on hand-written reviews and proposals                                                                                                                                  |

`parked` and `architecture` are not triage roles.

Factory labels such as `needs-human` and `agent:*` have separate task meanings; they are not triage roles. When a skill names a role, use the corresponding label above.
