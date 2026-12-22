// Seatbelt takes a sandbox's PATH from the host's when it opens. This runs `use` with `toolPath()` first on the host
// PATH, then puts the host PATH back, so host-side commands never see it. Opens may overlap: the first saves the host
// PATH and the last restores it. With no `toolPath`, `use` runs as it is.
export function sandboxToolPathSwap(toolPath: (() => string) | undefined) {
  let holders = 0;
  let hostPath: string | undefined;
  return async <Result>(use: () => Promise<Result>) => {
    if (!toolPath) return use();
    if (holders++ === 0) {
      hostPath = process.env.PATH ?? "";
      process.env.PATH = `${toolPath()}:${hostPath}`;
    }
    try {
      return await use();
    } finally {
      if (--holders === 0) process.env.PATH = hostPath;
    }
  };
}
