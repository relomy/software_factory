import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const MIN_TOKEN_BYTES = 16;

const digest = (value) => createHash("sha256").update(value).digest("hex");

// ps output stays in memory, including on errors. Never propagate its errors,
// which can carry captured stdout/stderr. The caller supplies the process reader.
// A failing check is reported to onFailure by fixed name only, never by value,
// so a CI log shows which proof failed without exposing launch environments.
export function probeLaunch({
  pid,
  script,
  parent,
  marker,
  proof,
  ps,
  onFailure,
}) {
  const fail = (check) => {
    try {
      onFailure?.(check);
    } catch {}
    return false;
  };
  try {
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !/^[a-f0-9]{64}$/.test(marker)
    )
      return fail("input");
    if (proof.marker !== marker || proof.auth.length !== 2)
      return fail("proof-marker");
    for (const entry of proof.auth) {
      if (
        !Number.isSafeInteger(entry.length) ||
        entry.length < 1 ||
        entry.length > 4096 ||
        !/^[a-f0-9]{64}$/.test(entry.hash)
      )
        return fail("proof-shape");
    }
    const before = ps([
      "-ww",
      "-p",
      String(pid),
      "-o",
      "pid=,ppid=,uid=,lstart=,command=",
    ]).trim();
    const identity = before.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
    if (
      !identity ||
      Number(identity[1]) !== pid ||
      Number(identity[3]) !== process.getuid() ||
      (parent && Number(identity[2]) !== parent)
    )
      return fail("process-identity");
    if (!before.includes(` ${script} `)) return fail("script-path");
    // -E on macOS exposes the launch environment: exactly the exec boundary
    // under test. Linux e is used only for portable fixture coverage.
    const launch = ps([
      process.platform === "darwin" ? "-E" : "e",
      "-ww",
      "-p",
      String(pid),
      "-o",
      "command=",
    ]);
    if (!launch.includes(` CREDENTIAL_PROBE_MARKER=${marker}`))
      return fail("marker");
    if (
      /\b(?:PRODUCT_CHECKOUT_TOKEN|GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+))=/.test(
        launch,
      )
    )
      return fail("credential-variable");
    const bytes = Buffer.from(launch);
    for (const [index, { length, hash }] of proof.auth.entries()) {
      for (let offset = 0; offset + length <= bytes.length; offset++) {
        if (digest(bytes.subarray(offset, offset + length)) === hash)
          return fail(index === 0 ? "token-fingerprint" : "basic-fingerprint");
      }
    }
    const after = ps([
      "-ww",
      "-p",
      String(pid),
      "-o",
      "pid=,ppid=,uid=,lstart=,command=",
    ]).trim();
    return before === after || fail("unstable-identity");
  } catch {
    return fail("inspection-error");
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (process.argv[2] === "--capture") {
    try {
      const token = process.env.PRODUCT_CHECKOUT_TOKEN;
      const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
      if (!token || !process.env.GIT_CONFIG_VALUE_0?.includes(basic))
        throw new Error();
      // The probe matches the token against every byte window of the launch
      // environment, so a short token can match ambient values by chance.
      if (Buffer.byteLength(token) < MIN_TOKEN_BYTES) {
        for (const role of ["supervisor", "product"])
          console.error(`${role} check failed: token-too-short`);
        throw new Error();
      }
      const marker = randomBytes(32).toString("hex");
      writeFileSync(
        join(process.argv[3], ".credential-proof"),
        JSON.stringify({
          marker,
          auth: [token, basic].map((value) => ({
            length: Buffer.byteLength(value),
            hash: digest(value),
          })),
        }),
        { mode: 0o600, flag: "wx" },
      );
      console.log(marker);
    } catch {
      console.log("supervisor fail\nproduct fail");
      process.exitCode = 1;
    }
  } else {
    let supervisor = false;
    let product = false;
    try {
      const ps = (args) =>
        execFileSync("/bin/ps", args, {
          encoding: "utf8",
          timeout: 5000,
          maxBuffer: 4 * 1024 * 1024,
          stdio: ["ignore", "pipe", "pipe"],
        });
      const proof = JSON.parse(readFileSync(".credential-proof", "utf8"));
      const pid = process.pid;
      const parent = Number(ps(["-p", String(pid), "-o", "ppid="]).trim());
      const common = { marker: process.env.CREDENTIAL_PROBE_MARKER, proof, ps };
      const report = (role) => (check) =>
        console.error(`${role} check failed: ${check}`);
      supervisor = probeLaunch({
        ...common,
        onFailure: report("supervisor"),
        pid: parent,
        script: resolve(
          process.env.GITHUB_WORKSPACE,
          "scripts/task-workspace.mjs",
        ),
      });
      product = probeLaunch({
        ...common,
        onFailure: report("product"),
        pid,
        parent,
        script: resolve(
          process.env.GITHUB_WORKSPACE,
          "scripts/credential-probe.mjs",
        ),
      });
    } catch {
      console.error("probe check failed: setup");
    }
    console.log(
      `supervisor ${supervisor ? "pass" : "fail"}\nproduct ${product ? "pass" : "fail"}`,
    );
    process.exitCode = supervisor && product ? 0 : 1;
    if (supervisor && product) {
      const child = spawn(process.argv[2], process.argv.slice(3), {
        stdio: "inherit",
      });
      process.exitCode = await new Promise((done) => {
        child.on("error", () => done(1));
        child.on("close", (code) => done(code ?? 1));
      });
    }
  }
}
