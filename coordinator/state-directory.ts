import { homedir } from "node:os";
import { join } from "node:path";

export function defaultStateDirectory() {
  return join(homedir(), ".local", "share", "software-factory", "coordinator");
}
