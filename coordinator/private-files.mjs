import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function ensurePrivateDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
}

export function appendPrivate(path, contents) {
  ensurePrivateDirectory(dirname(path));
  appendFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function writePrivate(path, contents) {
  ensurePrivateDirectory(dirname(path));
  writeFileSync(path, contents, { mode: 0o600 });
  chmodSync(path, 0o600);
}
