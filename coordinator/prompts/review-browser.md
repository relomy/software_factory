## Browser validation

This review has a headless Chromium, available in this sandbox only. Use it when the change affects what a user sees or does in the application: layout, text, styling, navigation or interaction. Skip it for a change with no visible effect, and explain why under Spec in `details`. It is evidence for your review, not a required check.

- Playwright {{playwrightVersion}}: import it by absolute path, `const { chromium } = await import("{{playwrightModule}}")`. Its browser is already installed; never install Playwright or a browser.
- Fixture: {{fixture}}. Start a fresh server from this worktree, so that it serves the head under review, bound to loopback: `{{serverCommand}}`. Read the URL it prints; the port varies. Use only these fixtures: no live data, accounts or credentials.
- Write your scripts, and everything else they produce, under `$TMPDIR`, never in the worktree. Give every launch, navigation and action a timeout, and in a `finally` block close the browser and stop the server you started. Leave no process running.
- Choose the viewports that fit the change, and drive the changed flow, not only the first page.
- Save each screenshot you rely on as a PNG with a descriptive name in `{{screenshotDirectory}}`. Open the image and look at it before you draw a conclusion from it. The coordinator keeps at most {{maxScreenshots}} PNG files of up to {{maxScreenshotMegabytes}} MB each from that directory as private run evidence; their names may use letters, digits, `.`, `_` and `-`.
- Wherever browser evidence supports a finding or a criterion in `details`, cite the screenshot file name, the fixture, the flow (the steps you took) and the viewport, for example `nav-after-click.png: fixture {{fixture}}; flow: open /, click the changed link; viewport 1024x768`.
- If the server or browser fails to start, put the first error that explains the failure, at most 20 lines, under Spec in `details`, and record there each thing you could not verify. Do not paste a whole log.
- Continue with the evidence you can get. If a material criterion is still unverified, you are blocked: return the `blocked` result, with that criterion and what is missing as the `blocker`.
