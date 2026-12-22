## Browser validation

{{visualEvidenceNotice}}This review has a headless Chromium, available in this sandbox only. Screenshots are required when the change touches the repository's UI paths: this section then names the matched paths, and no explanation waives the requirement. Capture each changed route at {{captureWidths}}, unless the issue asks otherwise. Open every page with Playwright's `colorScheme: "dark"` (`browser.newContext({ colorScheme: "dark" })`), on the head's server and, when a base is served, on the base's, for "before" and "after" alike. When the change touches theme code, or the issue asks for light, also capture the affected states in light, with `light` in the `<state>` part of the file name (`after--<state>-light--390.png`, `before--<state>-light--390.png`), so that a `before--<state>--390.png` and `after--<state>--390.png` pair always has the same colour scheme. When no paths are named, use the browser if the change affects what a user sees or does in the application: layout, text, styling, navigation or interaction. Skip it then only for a change with no visible effect, and say why in your report.

- Playwright {{playwrightVersion}}: import it by absolute path, `const { chromium } = await import("{{playwrightModule}}")`. Its browser is already installed; never install Playwright or a browser.
- Fixture: {{fixture}}. Start a fresh server from this worktree, so that it serves the head under review, bound to loopback: `{{serverCommand}}`. Read the URL it prints; the port varies. Use only these fixtures: no live data, accounts or credentials.
- Write your scripts, and everything else they produce, under `$TMPDIR`, never in the worktree. Give every launch, navigation and action a timeout, and in a `finally` block close the browser and stop the server you started. Leave no process running.
- Drive the changed flow as a user would, by pointer and keyboard, until every point with visible behaviour has browser evidence. A point you cannot settle is settled by a command you run, or you report it as a point you could not settle, naming the barrier that stopped it.
- Find elements with user-facing locators (`getByRole` with the accessible name) and judge what is shown by locator visibility; use `page.evaluate` for layout measurements.
- Listen with `page.on('console')` and `page.on('pageerror')` from the first navigation, and report every error and warning.
- Save each screenshot you rely on as a PNG with a descriptive name in `{{screenshotDirectory}}`. Open the image and look at it before you draw a conclusion from it. The coordinator keeps at most {{maxScreenshots}} PNG files of up to {{maxScreenshotMegabytes}} MB each from that directory as private run evidence; their names may use letters, digits, `.`, `_` and `-`.
- Wherever browser evidence supports a point you report, cite the screenshot file name, the fixture, the flow (the steps you took) and the viewport, for example `nav-after-click.png: fixture {{fixture}}; flow: open /, click the changed link; viewport 1024x768`.
- If the server or browser fails to start, report the first error that explains the failure, at most 20 lines, and each thing you could not verify. Do not paste a whole log.
- Continue with the evidence you can get. If a point that needs the browser is still unverified, report it as a point you could not settle, with what is missing.
- Your screenshots reach the pull request body through the harness: the coordinator places them there, and the description's screenshots are the coordinator's to update. Judge the evidence by what the screenshots show.
- Show each changed UI state with the first of these that works:
  1. On its real route, from the fixture. When the fixture lacks the data for the changed state, add it in a fix commit and take the screenshots again.
  2. Otherwise, render the changed component in isolation on a dev harness route, and say so.
  3. Otherwise, state the gap and why: the run then ends in human review.
     Set `screenshotEvidence` in the result that lists your findings to `{"rung": "fixture-route", "reason": null}`, `{"rung": "isolated-render", "reason": null}` or `{"rung": "stated-gap", "reason": "<one line>"}` for the rung you reached, and to null when you took no screenshots.
- Fixture data written only to make a screenshot look good, rather than to stay plausible, is a finding.
{{beforeNotice}}
