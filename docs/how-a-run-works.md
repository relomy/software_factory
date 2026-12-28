# How a factory run works

For people. It shows which agents start fresh and which get another prompt in the same conversation.

- **Fresh**: a new agent that remembers nothing. It knows only its prompt and what it can read in the repository.
- **Same conversation**: the agent from the step before gets another prompt. It still remembers everything it read and ran.
- **The coordinator** is ordinary code, not an agent. It runs the checks, sends the prompts, pushes commits and posts comments.

## Who remembers what

| Step                           | Fresh or same?       | What it is given                                                    |
| ------------------------------ | -------------------- | ------------------------------------------------------------------- |
| **Exploring an issue**         |                      |                                                                     |
| Explorer                       | 🔵 Fresh             | The issue, its discussion and some of what they link to             |
| **Writing the change**         |                      |                                                                     |
| Implementer                    | 🔵 Fresh             | The issue and its discussion                                        |
| Corrector                      | 🔵 Fresh every time  | The issue and what failed                                           |
| Standards reviewer             | 🔵 Fresh             | The change; it reads the coding standards itself                    |
| Reviewer                       | 🔵 Fresh             | The issue, the pull request and the standards reviewer's report     |
| **Reviewing the pull request** |                      |                                                                     |
| 1. Review                      | 🔵 Fresh             | The issue, the pull request and people's comments on both           |
| 2. List                        | 🟢 Same conversation | A request to list what it found                                     |
| 3. Settle                      | 🟢 Same conversation | The problems it suspects but hasn't confirmed                       |
| 4. Fix                         | 🟢 Same conversation | The findings it confirmed                                           |
| 5. Repair                      | 🟢 Same conversation | The checks its fixes broke                                          |
| 6. Retake                      | 🟢 Same conversation | The problems it fixed, to take the screenshots again and check each |

**One exception.** If an agent's answer is missing, unusable or incomplete, the coordinator may ask that same agent again, in the same conversation. This only gets the answer finished. It is not a new step.

## Exploring an issue

This run is optional and separate. An issue labelled `agent:explore` starts it. One fresh agent investigates and reports; it never delivers a fix.

```mermaid
flowchart TB
  issue([Issue]) --> load["Coordinator<br/>gathers the issue and its discussion"]
  load --> explorer["Explorer<br/>investigates, may try things out"]
  explorer -- "its report" --> post["Coordinator<br/>posts the report"]
  post --> done([Report posted on the issue])

  classDef fresh fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef code fill:#e5e7eb,stroke:#6b7280,color:#0f172a
  class explorer fresh
  class load,post code
```

Nothing follows automatically: you decide what to do with the report. If you later ask for the change to be written, the implementer is given the report, but not the explorer's conversation. If time runs out, the coordinator posts the latest partial report, if there is one.

An issue that asks for an architecture review runs the same way. The coordinator then also opens up to two issues for the ideas it proposes, and closes the review issue.

## Writing the change

An issue labelled `agent:implement` starts this run, whether or not it was explored first. Every blue box is a different, fresh agent.

```mermaid
flowchart TB
  issue([Issue]) --> impl["Implementer<br/>writes the code"]
  impl --> checks{"Coordinator<br/>runs the checks"}
  checks -- "this change broke one" --> fix["Corrector<br/>fixes the failure"]
  fix --> checks
  checks -- "pass" --> draft["Coordinator<br/>opens a draft PR"]
  draft --> std["Standards reviewer<br/>reads, changes nothing"]
  std -- "its report" --> rev["Reviewer<br/>lists the issue's points, checks them,<br/>then fixes the confirmed gaps"]
  rev --> final{"Coordinator<br/>checks any new commits"}
  final -- "this change broke one" --> fix2["Corrector<br/>fixes the failure"]
  fix2 --> final
  final -- "pass" --> ready([PR marked ready])

  classDef fresh fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef code fill:#e5e7eb,stroke:#6b7280,color:#0f172a
  class impl,fix,fix2,std,rev fresh
  class checks,draft,final code
```

A run gets two corrections in total. If it still can't pass, or needs an answer from you, it stops there.

## Reviewing the pull request

This is a separate run. It normally starts by itself after the run that writes the change, or when you label a pull request `agent:review`. Blue is where the agent starts fresh; green is the same agent carrying on.

```mermaid
flowchart TB
  pr([PR]) --> pre{"Coordinator<br/>runs the checks"}
  pre -- "fail" --> stop([Review ends])
  pre -- "pass" --> review

  subgraph one ["One agent, one conversation"]
    review["1. Review<br/>looks for problems"] --> list["2. List<br/>writes down each finding"]
    list --> settle["3. Settle<br/>proves or rules out each suspicion"]
    settle -- "some confirmed" --> fix["4. Fix<br/>fixes the confirmed ones"]
    repair["5. Repair, once<br/>fixes what its fixes broke"]
    retake["6. Retake, when the page changed<br/>takes the screenshots again and looks"]
  end

  settle -- "none confirmed" --> post([Review posted])
  fix --> check{"Coordinator<br/>checks the fixes"}
  check -- "pass, page unchanged" --> push([Fixes pushed, review posted])
  check -- "pass, a fix changed the page" --> retake
  retake -- "a problem still visible: one more fix, once" --> fix
  retake -- "gone, or could not be retaken" --> push
  check -- "the fixes broke one" --> repair
  repair --> recheck{"Coordinator<br/>checks again"}
  recheck -- "pass" --> push
  recheck -- "fail" --> drop([Fixes dropped, review still posted])

  classDef fresh fill:#dbeafe,stroke:#2563eb,color:#0f172a
  classDef same fill:#dcfce7,stroke:#16a34a,color:#0f172a
  classDef code fill:#e5e7eb,stroke:#6b7280,color:#0f172a
  class review fresh
  class list,settle,fix,repair,retake same
  class pre,check,recheck code
```

If there is nothing to settle, that step is skipped. In a repository the factory reviews in a browser, a fix that changed a page's files is followed by a retake of the screenshots, so the review shows the fixed page: a problem still visible gets one more fix and one more retake, and is left for you after that. Anything it still can't prove or rule out is left for you in the review.

This agent never sees the implementer's or the reviewer's conversation from the run that wrote the change. It isn't given that reviewer's posted comment either, so it starts with its own view of the change.

For the full detail, see [architecture.md](architecture.md).
