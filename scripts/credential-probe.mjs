import { createHash, randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const digest = (value) => createHash("sha256").update(value).digest("hex");

// ps output stays in memory, including on errors. Never propagate its errors,
// which can carry captured stdout/stderr. The caller supplies the process reader.
export function probeLaunch({ pid, script, parent, marker, proof, ps }) {
  try {
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !/^[a-f0-9]{64}$/.test(marker)
    )
      return false;
    if (proof.marker !== marker || proof.auth.length !== 2) return false;
    for (const entry of proof.auth) {
      if (
        !Number.isSafeInteger(entry.length) ||
        entry.length < 1 ||
        entry.length > 4096 ||
        !/^[a-f0-9]{64}$/.test(entry.hash)
      )
        return false;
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
      return false;
    if (!before.includes(` ${script} `)) return false;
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
    if (
      !launch.includes(` CREDENTIAL_PROBE_MARKER=${marker}`) ||
      /\b(?:PRODUCT_CHECKOUT_TOKEN|GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+))=/.test(
        launch
      )
    )
      return false;
    const bytes = Buffer.from(launch);
    for (const { length, hash } of proof.auth) {
      for (let offset = 0; offset + length <= bytes.length; offset++) {
        if (digest(bytes.subarray(offset, offset + length)) === hash)
          return false;
      }
    }
    return (
      before ===
      ps([
        "-ww",
        "-p",
        String(pid),
        "-o",
        "pid=,ppid=,uid=,lstart=,command=",
      ]).trim()
    );
  } catch {
    return false;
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
        { mode: 0o600, flag: "wx" }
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
      supervisor = probeLaunch({
        ...common,
        pid: parent,
        script: resolve(
          process.env.GITHUB_WORKSPACE,
          "scripts/task-workspace.mjs"
        ),
      });
      product = probeLaunch({
        ...common,
        pid,
        parent,
        script: resolve(
          process.env.GITHUB_WORKSPACE,
          "scripts/credential-probe.mjs"
        ),
      });
    } catch {}
    console.log(
      `supervisor ${supervisor ? "pass" : "fail"}\nproduct ${product ? "pass" : "fail"}`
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
