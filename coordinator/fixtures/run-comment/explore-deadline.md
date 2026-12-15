<!-- software-factory-explore:<RUN-ID> -->

## Explore: failure — deadline-terminated

<details>
<summary>Run</summary>

failure — deadline-terminated

Run: <RUN-ID>
Starting revision: <STARTING-REVISION>
Writer: {"mode":"gh-fallback","login":"operator"}

</details>

No usable partial report was saved before the overall deadline. Investigation stopped; no findings or conclusion are established.

<details>
<summary>Linked context</summary>

### References read and context limitations

Only explicit first-hop references in the complete originating discussion are selected, in appearance order: at most 20 candidates, 5 read attempts, 8 KiB per reference and 24 KiB total. Links inside references are not followed. Unsupported, inaccessible and over-budget references may contain material evidence; conclusions remain limited by these omissions.

No linked references were found in the originating discussion.

</details>

<details>
<summary>Run record</summary>

<!-- software-factory-run-record:<RUN-ID> -->

### Run record

```json
{
  "schema": 1,
  "operation": "explore",
  "target": {
    "repository": "owner/project",
    "number": 9
  },
  "runId": "<RUN-ID>",
  "taskId": "<RUN-ID>",
  "runNumber": 1,
  "status": "failed",
  "explore": {
    "outcome": null,
    "terminationReason": "deadline"
  },
  "stopCategory": "timeout",
  "review": "not-reviewed",
  "pullRequest": null,
  "phases": [
    {
      "name": "exploration",
      "attempt": 1,
      "seconds": null
    }
  ],
  "startingRevision": "<STARTING-REVISION>",
  "modelRequested": null,
  "modelResolved": "unknown",
  "cost": "not-reported",
  "automaticRetries": [],
  "workspace": null
}
```

</details>
