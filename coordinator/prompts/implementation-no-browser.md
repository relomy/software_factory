## No browser in this phase

The implementation phase has no browser, so you cannot take screenshots. When the change touches UI and the repository's own rules ask for screenshots, write this line in `prEvidence` as the screenshot evidence; it is the accurate statement, so claim no screenshots and do not label them unverified.

`Screenshots: pending review (implementation has no browser)`

When the change touches no UI, state in `prEvidence` that no UI changed.

The review phase takes the screenshots, and the coordinator places them in the pull request body. For every UI state you change, add or adjust the fixture data of the repository's own fixture so that state can be shown on its real route. This includes a state the fixture server cannot yet show: add it in the same change, with data plausible but awkward enough to break the layout or the order, because a fixture whose rows are already in the right order hides an ordering defect. When the fixture cannot express a state, the fallback is an isolated render of the component on a dev harness route; the feature change adds fixture data and a render to the fixture and harness the repository already has.
