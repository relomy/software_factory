## No browser in this phase

The implementation phase has no browser, so you cannot take screenshots. When the repository's own rules ask for screenshots, write this line in `prEvidence` as the screenshot evidence; it is the accurate statement, so claim no screenshots and do not label them unverified.

`Screenshots: pending review (implementation has no browser)`

The review phase takes the screenshots, and the coordinator places them in the pull request body. For every UI state you change, add or adjust the fixture data of the repository's own fixture so that state can be shown on its real route. When the fixture cannot express a state, the fallback is an isolated render of the component on a dev harness route; do not build new fixture infrastructure in a feature change.
