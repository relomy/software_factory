# Triage labels

The skills use five canonical triage roles. Their configured labels in this repo are identity mappings:

| Role              | Label                         | Meaning                                                                                    |
| ----------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `needs-triage`    | `needs-triage`                | Maintainer needs to evaluate this ticket                                                   |
| `needs-info`      | `needs-info`                  | Waiting on the reporter for more information                                               |
| `ready-for-agent` | `ready-for-agent`             | Fully specified and ready for an agent run                                                 |
| `needs-decision`  | `needs-decision`              | The owner decides, closes as completed, or rewrites the issue (the queue after an Explore) |
| `ready-for-human` | `needs-decision`              | `needs-decision`                                                                           | The owner decides, closes as completed, or rewrites the issue (the queue after an Explore) |
| `ready-for-human` | Requires human implementation |
| `wontfix`         | `wontfix`                     | Will not be actioned                                                                       |

`npm run onboard` ensures `needs-triage`, `needs-info`, `ready-for-agent` and `needs-decision` (with the `agent:*` request labels) on each source repository: it creates them with a fixed colour and description and corrects drift; see [Onboarding](../ci.md). `needs-decision` is a factory label, not one of the five canonical roles.

Factory labels such as `needs-human` and `agent:*` have separate task meanings; they are not triage roles. When a skill names a role, use the corresponding label above.
