import { constants } from "node:fs";
import fs, { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { hostGit } from "./host-git.mjs";
import { safeApiOperation, writerFailureReason } from "./writer-failure.mjs";

function assertGitAuth(repositoryPath) {
  // GIT_CONFIG redirects `git config` itself, hiding the transport repository's config.
  if (process.env.GIT_CONFIG)
    throw new Error("Unattended git refuses inherited GIT_CONFIG");
  // A URL path-specific header wins over the injected host-wide Authorization header.
  // Reject every URL-specific header, including included/worktree config, without reading
  // or reporting its value. Repeat for the actual transport repository (legacy runs too).
  const keys = hostGit(repositoryPath, "config", "--name-only", "--list");
  if (keys.split("\n").some((key) => /^http\..+\.extraheader$/iu.test(key)))
    throw new Error("Unattended git refuses URL-specific HTTP headers");
  if (
    keys
      .split("\n")
      .some((key) =>
        /^(?:url\..+\.(?:insteadof|pushinsteadof)|http(?:\..+)?\.cookiefile|http\..+\.followredirects)$/iu.test(
          key
        )
      )
  )
    throw new Error(
      "Unattended git refuses URL rewrites, cookies or redirects"
    );
}

// Sandcastle 0.14's Seatbelt system roots and host PATH discovery grant reads independently
// of Unix ownership. Include symlinked tool installations (including node_modules packages),
// conservatively covering their containing installation rather than only an executable.
async function sandboxReadRoots() {
  const roots = [
    "/bin",
    "/sbin",
    "/usr",
    "/System",
    "/Library",
    "/opt",
    "/private/etc",
    "/private/var/db",
    "/private/var/select",
    "/dev",
    tmpdir(),
  ];
  const developer = await realpath("/var/db/xcode_select_link").catch(
    () => null
  );
  if (developer) roots.push(developer);
  for (const entry of (process.env.PATH ?? "").split(":")) {
    if (!entry.startsWith("/")) continue;
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
    const directory = await realpath(entry).catch(() => null);
    if (!directory) continue;
    roots.push(directory);
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
    for (const name of await readdir(directory).catch(() => [])) {
      const path = resolve(directory, name);
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
      const directoryEntry = await fs.lstat(path).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!directoryEntry?.isSymbolicLink()) continue;
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
      const target = await realpath(path).catch(() => null);
      if (!target) continue;
      let installation = dirname(target);
      while (installation.split(sep).includes("node_modules"))
        installation = dirname(installation);
      roots.push(installation);
    }
  }
  return roots;
}

// Consume host authentication flags before command parsing. Neither the path nor the token belongs in
// runner options, saved execution configuration, or workflow environment variables.
export async function writerAccess(args, { gh, stateDirectory, preflight }) {
  let unattended = false;
  let file;
  const remaining = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--unattended") unattended = true;
    else if (args[i] === "--writer-token-file") {
      file = args[++i];
      if (!file || file.startsWith("--"))
        throw new Error("--writer-token-file requires a value");
    } else remaining.push(args[i]);
  }
  preflight?.(remaining);
  if (!unattended && !file) return { args: remaining };
  if (!["run", "review", "explore", "repair-activity"].includes(args[0]))
    throw new Error(
      "Writer credential flags apply only to run, review, explore and repair-activity"
    );
  if (unattended && !file)
    throw new Error("--unattended requires --writer-token-file");
  for (const flag of [
    "--repo",
    "--state-dir",
    "--codex-home",
    "--writer-token-file",
  ])
    if (args.filter((arg) => arg === flag).length > 1)
      throw new Error(
        `Duplicate ${flag} is not allowed with a writer token file`
      );
  const path = await realpath(file);
  const entry = await lstat(file);
  const parent = await stat(dirname(path));
  const privateOwned = (info) =>
    !(info.mode & 0o077) && (!process.getuid || info.uid === process.getuid());
  if (!entry.isFile() || entry.isSymbolicLink() || !privateOwned(parent))
    throw new Error(
      "Writer token file and parent must be owner-only and operator-owned; no symlinks"
    );
  const value = (flag) => args[args.indexOf(flag) + 1];
  for (const root of [
    ...(await sandboxReadRoots()),
    "/tmp",
    "/var/tmp",
    stateDirectory,
    ...["--repo", "--state-dir", "--codex-home"]
      .filter((flag) => args.includes(flag))
      .map(value),
  ].filter(Boolean)) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Keep sequential: validate credential exclusion roots without issuing parallel filesystem requests.
    const canonical = await realpath(resolve(root)).catch(() => resolve(root));
    if (
      canonical === sep ||
      path === canonical ||
      path.startsWith(canonical + sep)
    )
      throw new Error(
        "Writer token must be outside repositories, temporary directories and sandbox/evidence storage or sandbox read roots"
      );
  }
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  );
  let token;
  try {
    const info = await handle.stat();
    if (!info.isFile() || !privateOwned(info) || !(info.mode & 0o400))
      throw new Error(
        "Writer token file must be readable, owner-only and operator-owned"
      );
    token = (await handle.readFile("utf8")).trim();
    if (!token || /\s|\0/u.test(token))
      throw new Error("Writer token file must contain one nonblank token");
  } finally {
    await handle.close();
  }
  if (unattended && args.includes("--repo")) {
    assertGitAuth(resolve(value("--repo")));
    const url = hostGit(
      resolve(value("--repo")),
      "remote",
      "get-url",
      "origin"
    );
    if (!/^https:\/\/github\.com\/[^@\s]+$/u.test(url.trim()))
      throw new Error(
        "Unattended access requires an HTTPS github.com origin without embedded credentials"
      );
  }
  let stopped = false;
  let rejection;
  const controller = new AbortController();
  const assertActive = (repositoryPath) => {
    if (stopped)
      throw new Error(
        `Unattended GitHub access stopped after ${rejection?.category ?? "failure"}${rejection?.detail ? `: ${rejection.detail}` : ""}`
      );
    if (repositoryPath) {
      try {
        assertGitAuth(repositoryPath);
      } catch (error) {
        stopped = true;
        controller.abort(error);
        throw error;
      }
    }
  };
  const reject = (detail) => {
    stopped = true;
    const message = typeof detail === "string" ? detail : "";
    // A closed reason leads the detail (`hook failure`, `credential rejection`, `HTTP status <code>`). Later calls name
    // it once, then any remaining detail.
    const [lead, ...rest] = message.split("; ");
    const named =
      /^(?:hook failure|credential rejection|HTTP status \d{3})$/u.test(lead);
    const category = named ? lead : "GitHub access failure";
    const remainder = named ? rest.join("; ") : message;
    const error = new Error(
      `Unattended GitHub access failed${message ? ` (${message})` : ""}; no further GitHub calls permitted`
    );
    rejection = { category, detail: remainder };
    controller.abort(error);
    return error;
  };
  const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
  const access = unattended
    ? {
        assertActive,
        reject,
        signal: controller.signal,
        env: {
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "/usr/bin/false",
          // Git applies this legacy command-scope string after GIT_CONFIG_COUNT.
          // It must not re-enable helpers or replace our credential/configuration.
          GIT_CONFIG_PARAMETERS: "",
          GIT_CONFIG_COUNT: "4",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "http.extraHeader",
          GIT_CONFIG_VALUE_1: "",
          GIT_CONFIG_KEY_2: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_2: `Authorization: Basic ${basic}`,
          GIT_CONFIG_KEY_3: "http.followRedirects",
          GIT_CONFIG_VALUE_3: "false",
        },
      }
    : undefined;
  return {
    args: remaining,
    env: { FACTORY_WRITER_TOKEN: token },
    access,
    strictIdentity: unattended,
    gh: async (commandArgs, { operation: label, ...options } = {}) => {
      if (unattended) assertActive();
      try {
        const result = await gh(commandArgs, {
          ...options,
          env: {
            ...options.env,
            GH_TOKEN: token,
            GITHUB_TOKEN: "",
            GH_ENTERPRISE_TOKEN: "",
            GITHUB_ENTERPRISE_TOKEN: "",
          },
        });
        if (
          unattended &&
          commandArgs[0] === "api" &&
          commandArgs[1] === "user" &&
          !result.trim()
        )
          throw Object.assign(new Error("Missing writer login"), {
            code: "MISSING_LOGIN",
          });
        return result;
      } catch (error) {
        if (unattended) {
          // Only allowlisted metadata crosses this boundary: no raw error, output,
          // endpoint, argument, credential or path is retained, even as a cause.
          const operation = safeApiOperation(commandArgs, label);
          const exit =
            Number.isInteger(error?.exitCode) &&
            error.exitCode >= 0 &&
            error.exitCode <= 255
              ? error.exitCode
              : "unknown";
          const category =
            {
              __proto__: null,
              ENOENT: "unavailable",
              EACCES: "unavailable",
              ETIMEDOUT: "timeout",
              ABORT_ERR: "aborted",
              MISSING_LOGIN: "missing-login",
            }[error?.code] ??
            (exit !== "unknown" ? "process-exit" : "command-failure");
          const reason =
            writerFailureReason(error) ??
            `gh ${operation}; category=${category}; exit=${exit}`;
          throw reject(reason);
        }
        // oxlint-disable-next-line eslint/preserve-caught-error -- The original command error can contain credentials; this boundary deliberately discards it.
        throw new Error("GitHub access with writer token failed");
      }
    },
  };
}
