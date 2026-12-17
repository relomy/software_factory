export {};

const originalFetch = globalThis.fetch;
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);

globalThis.fetch = async (input, init) => {
  const url = URL.parse(input instanceof Request ? input.url : input);
  const host = url?.hostname;
  if (host && !loopbackHosts.has(host)) {
    throw new Error(
      `Unit tests may not reach the network (${host}). Inject a fake fetch.`,
    );
  }
  return originalFetch(input, init);
};
