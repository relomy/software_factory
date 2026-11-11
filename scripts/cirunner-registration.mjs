import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const repository = "repos/relomy/software_factory/actions/runners";
const name = "software-factory-ci";
const ciArgs = [
  "-n",
  "-u",
  "cirunner",
  "/usr/bin/env",
  "-i",
  "HOME=/Users/cirunner",
  "USER=cirunner",
  "LOGNAME=cirunner",
  "PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
  "TMPDIR=/Users/cirunner/ci-tmp/",
  "/bin/bash",
  "/Users/cirunner/ci-provision/prepare.sh",
];

// The process boundary is injected so tests need neither credentials nor sudo.
// Child output (including errors) is never forwarded: it may contain a token.
export function provisionRegistration(mode, execute) {
  if (!["--register", "--verify"].includes(mode))
    throw new Error("invalid registration mode");
  function run(command, args, input = "") {
    const result = execute(command, args, {
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 120000,
    });
    if (result.status !== 0 || result.error)
      throw new Error(
        "runner identity operation failed; inspect state locally without publishing logs"
      );
    try {
      return JSON.parse(result.stdout.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(
        `invalid ${command === "sudo" ? "local identity" : "GitHub runner identity API"} response; service must remain stopped`
      );
    }
  }
  const identity = () => run("sudo", [...ciArgs, "--identity"]);
  const verify = (local) => {
    if (
      !local ||
      local.gitHubUrl !== "https://github.com/relomy/software_factory" ||
      local.agentName !== name ||
      !Number.isSafeInteger(local.agentId) ||
      local.agentId <= 0 ||
      local.workFolder !== "_work"
    )
      throw new Error("local runner identity mismatch");
    const remote = run("gh", [
      "api",
      "--hostname",
      "github.com",
      `${repository}/${local.agentId}`,
    ]);
    const labels = remote.labels?.map((label) => label.name).sort();
    if (
      remote.id !== local.agentId ||
      remote.name !== name ||
      remote.os !== "macOS" ||
      remote.status !== "offline" ||
      remote.busy !== false ||
      JSON.stringify(labels) !==
        JSON.stringify(["ARM64", "macOS", "self-hosted", name].sort())
    )
      throw new Error(
        "GitHub runner identity mismatch; service must remain stopped"
      );
  };
  const local = identity();
  if (local !== null || mode === "--verify") {
    verify(local);
    return;
  }
  const registration = run("gh", [
    "api",
    "--hostname",
    "github.com",
    "--method",
    "POST",
    `${repository}/registration-token`,
  ]);
  if (
    typeof registration?.token !== "string" ||
    !/^[A-Za-z0-9_-]+$/.test(registration.token) ||
    !Number.isFinite(Date.parse(registration.expires_at)) ||
    Date.parse(registration.expires_at) <= Date.now()
  )
    throw new Error("invalid or expired registration response");
  const result = execute("sudo", [...ciArgs, "--register"], {
    input: `${registration.token}\n`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 120000,
  });
  if (result.status !== 0 || result.error)
    throw new Error(
      "registration failed; service must remain stopped; do not publish runner diagnostics"
    );
  verify(identity());
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    provisionRegistration(process.argv[2], spawnSync);
    console.log(
      "Repository runner identity verified; service remains stopped."
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
