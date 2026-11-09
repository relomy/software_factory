# Human answer capture evidence

Updated: 2026-11-09

## Source reviewed

The human answered the readiness questions on [DK Results issue #247, comment 6752135762](https://github.com/relomy/dk_results/issues/247#issuecomment-6752135762). This source was read through GitHub without making tracker changes. The answer content is not duplicated here; the linked comment remains authoritative.

The answer specifies two decisions:

1. Limit the lint rule to direct `datetime.datetime.now` usage in `src/`; leave `date.today()` and `time.time()` outside scope, while allowing monotonic and performance clocks.
2. Inject clocks at meaningful boundaries and reuse existing clock arguments. Permit the existing production `Now` default with a narrow suppression or, if needed, a documented per-file exception limited to its processor module; add no other per-file exceptions.

The source comment was authored after the readiness question and answers that question. The coordinator capture command records its comment ID and body digest against the published question comment ID/digest and readiness attempt, then creates a linked readiness-only run. That explicit continuation was not run as part of this implementation.

## Implementation

The answer capture and explicit continuation were implemented in `software_factory@fd16d86a8b83ba918b4a43cfbc5828179a380287` for software_factory issue #2. Deterministic coordinator tests passed (39 tests); no live model run or GitHub write was performed.
