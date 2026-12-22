// The one way to put text into a shell command: single quotes around it, each embedded single quote closed, escaped and
// reopened. Every command the coordinator builds from a path, ref or script goes through here.
export function shellQuote(value: string) {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
