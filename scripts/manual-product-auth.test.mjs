import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("product clone sends ephemeral authorization to the repository", async () => {
  const root = mkdtempSync(join(tmpdir(), "product-auth-"));
  const repo = join(root, "remote.git");
  execFileSync("git", ["init", "--bare", repo], { stdio: "ignore" });
  execFileSync("git", ["--git-dir", repo, "update-server-info"]);
  let authorization;
  const server = createServer((request, response) => {
    authorization = request.headers.authorization;
    if (
      authorization !==
      `basic ${Buffer.from("x-access-token:fixture-token").toString("base64")}`
    ) {
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=fixture" });
      response.end();
      return;
    }
    try {
      const path = new URL(request.url, "http://localhost").pathname;
      if (!path.startsWith("/owner/repo.git/") || path.includes(".."))
        throw new Error("invalid path");
      response.end(
        readFileSync(join(repo, path.slice("/owner/repo.git/".length)))
      );
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    const child = spawn(
      "sh",
      [resolve("scripts/manual-product-ci.sh"), "unused"],
      {
        cwd: root,
        env: {
          ...process.env,
          GITHUB_SERVER_URL: `http://127.0.0.1:${server.address().port}`,
          GITHUB_REPOSITORY: "owner/repo",
          PRODUCT_CHECKOUT_TOKEN: "fixture-token",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: "ignore",
      }
    );
    await new Promise((done) => child.on("close", done));
    assert.equal(
      authorization,
      `basic ${Buffer.from("x-access-token:fixture-token").toString("base64")}`
    );
    const config = readFileSync(join(root, "product/.git/config"), "utf8");
    assert.match(config, /owner\/repo\.git/);
    assert.doesNotMatch(
      config,
      /fixture-token|extraheader|eC1hY2Nlc3MtdG9rZW4/
    );
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});
