// Seatbelt takes a sandbox's PATH from the host's when it opens. This runs `use` with `toolPath(scope)` first on the
// host PATH, then puts the host PATH back, so host-side commands never see it. The scope lets the model and review
// sandboxes add GNU `sed` while checks do not. Opens take turns, across every caller, so each one sees its own PATH
// and the last one restores the host's. With no `toolPath`, `use` runs as it is.
let openQueueTail: Promise<unknown> = Promise.resolve();

export function sandboxToolPathSwap(
  toolPath: ((scope: string) => string) | undefined,
  scope = "",
) {
  return async <Result>(use: () => Promise<Result>) => {
    if (!toolPath) return use();
    const previous = openQueueTail;
    let release!: () => void;
    openQueueTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const hostPath = process.env.PATH ?? "";
    process.env.PATH = `${toolPath(scope)}:${hostPath}`;
    try {
      return await use();
    } finally {
      process.env.PATH = hostPath;
      release();
    }
  };
}
