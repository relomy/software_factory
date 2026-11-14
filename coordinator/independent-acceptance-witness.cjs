// Preloaded (NODE_OPTIONS --require) by the independent-run acceptance gate into the processes a publication's
// pre-push hook starts. It only observes: when a node process is the test runner (`node --test`), it appends
// where that process ran and how it exited to the gate's witness file, and changes nothing else.
const { appendFileSync } = require("node:fs");

const file = process.env.FACTORY_ACCEPTANCE_WITNESS;
if (file && process.execArgv.includes("--test")) {
  const record = {
    pid: process.pid,
    cwd: process.cwd(),
    execArgv: process.execArgv,
    argv: process.argv.slice(1),
  };
  appendFileSync(file, `${JSON.stringify({ event: "start", ...record })}\n`);
  process.on("exit", (code) =>
    appendFileSync(
      file,
      `${JSON.stringify({ event: "exit", pid: process.pid, code })}\n`
    )
  );
}
