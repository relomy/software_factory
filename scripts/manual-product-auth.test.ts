import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createScratchRepo } from "./test-support/scratch-git-repo.ts";

test("product clone sends ephemeral authorization to the repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "product-auth-"));
  const repo = join(root, "remote.git");
  createScratchRepo(repo, { bare: true });
  execFileSync("git", ["--git-dir", repo, "update-server-info"]);
  let authorization: string | undefined;
  let config: string | undefined;
  const server = createServer((request, response) => {
    authorization = request.headers.authorization;
    const workspace = readdirSync(root).find((name) =>
      name.startsWith("product-ci-"),
    );
    if (workspace)
      config = readFileSync(
        join(root, workspace, "product/.git/config"),
        "utf8",
      );
    if (
      authorization !==
      `basic ${Buffer.from("x-access-token:fixture-token").toString("base64")}`
    ) {
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=fixture" });
      response.end();
      return;
    }
    try {
      const path = new URL(request.url!, "http://localhost").pathname;
      if (!path.startsWith("/owner/repo.git/") || path.includes(".."))
        throw new Error("invalid path");
      response.end(
        readFileSync(join(repo, path.slice("/owner/repo.git/".length))),
      );
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const child = spawn(
      "sh",
      [resolve("scripts/prepare-product-ci.sh"), "unused"],
      {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_SERVER_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
          GITHUB_REPOSITORY: "owner/repo",
          GITHUB_WORKSPACE: process.cwd(),
          RUNNER_TEMP: root,
          PRODUCT_CHECKOUT_TOKEN: "fixture-token",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: "ignore",
      },
    );
    await new Promise((done) => child.on("close", done));
    assert.equal(
      authorization,
      `basic ${Buffer.from("x-access-token:fixture-token").toString("base64")}`,
    );
    assert.match(config!, /owner\/repo\.git/);
    assert.doesNotMatch(
      config!,
      /fixture-token|extraheader|eC1hY2Nlc3MtdG9rZW4/,
    );
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
