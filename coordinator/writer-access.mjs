import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { hostGit } from "./host-git.mjs";

// Consume host authentication flags before command parsing. Neither the path nor the token belongs in
// runner options, saved execution configuration, or workflow environment variables.
export async function writerAccess(args, { gh, stateDirectory }) {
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
  if (!unattended && !file) return { args: remaining };
  if (!["run", "review", "explore"].includes(args[0]))
    throw new Error(
      "Writer credential flags apply only to run, review and explore"
    );
  if (unattended && !file)
    throw new Error("--unattended requires --writer-token-file");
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
    "/tmp",
    "/var/tmp",
    stateDirectory,
    ...["--repo", "--state-dir", "--codex-home"]
      .filter((flag) => args.includes(flag))
      .map(value),
  ].filter(Boolean)) {
    const canonical = await realpath(resolve(root)).catch(() => resolve(root));
    if (path === canonical || path.startsWith(canonical + sep))
      throw new Error(
        "Writer token must be outside repositories, temporary directories and sandbox/evidence storage"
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
  const controller = new AbortController();
  const assertActive = () => {
    if (stopped)
      throw new Error(
        "Unattended GitHub access stopped after credential rejection"
      );
  };
  const reject = () => {
    stopped = true;
    controller.abort(new Error("Unattended GitHub access failed"));
    return new Error(
      "Unattended GitHub access failed; no further GitHub calls permitted"
    );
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
          GIT_CONFIG_COUNT: "3",
          GIT_CONFIG_KEY_0: "credential.helper",
          GIT_CONFIG_VALUE_0: "",
          GIT_CONFIG_KEY_1: "http.extraHeader",
          GIT_CONFIG_VALUE_1: "",
          GIT_CONFIG_KEY_2: "http.https://github.com/.extraHeader",
          GIT_CONFIG_VALUE_2: `Authorization: Basic ${basic}`,
        },
      }
    : undefined;
  return {
    args: remaining,
    env: { FACTORY_WRITER_TOKEN: token },
    access,
    strictIdentity: unattended,
    gh: async (args, options = {}) => {
      if (unattended) assertActive();
      try {
        const result = await gh(args, {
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
          args[0] === "api" &&
          args[1] === "user" &&
          !result.trim()
        )
          throw new Error("Missing writer login");
        return result;
      } catch {
        if (unattended) throw reject();
        throw new Error("GitHub access with writer token failed");
      }
    },
  };
}
