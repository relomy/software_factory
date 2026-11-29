// What browser validation adds to a sandbox's options: one Mach service namespace, the provisioned tooling read-only and the
// path Playwright finds its browser at. Chromium's parent and helper processes meet through a Mach service named
// after the parent's pid, so the grant is by name prefix. It holds sandbox-wide for matching names, which is why it goes
// on a review-only sandbox and never on the shared model sandbox (ADR 0012).
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import type { BrowserTools } from "./browser-tools.ts";

export const CHROMIUM_RENDEZVOUS_PREFIX =
  "org.chromium.Chromium.MachPortRendezvousServer.";

export interface GrantableOptions {
  env?: Record<string, string>;
  mounts?: { hostPath: string; sandboxPath: string; readonly?: boolean }[];
}

export function grantBrowser<Options extends GrantableOptions>(
  options: Options,
  tools: BrowserTools
) {
  return {
    ...options,
    env: { ...options.env, PLAYWRIGHT_BROWSERS_PATH: tools.browsersPath },
    mounts: [
      ...(options.mounts ?? []),
      {
        hostPath: tools.directory,
        sandboxPath: tools.directory,
        readonly: true,
      },
    ],
    machServicePrefixes: [CHROMIUM_RENDEZVOUS_PREFIX],
  };
}

// Unpatched Sandcastle ignores an option it does not know, which would lose the grant silently. The patched option
// refuses an empty prefix before it looks at the host, so offering one tells whether the patch is installed.
export function sandcastleSupportsGrant(
  provider: (options: { machServicePrefixes: string[] }) => unknown = seatbelt
) {
  try {
    provider({ machServicePrefixes: [""] });
  } catch (error) {
    return (
      error instanceof TypeError &&
      error.message.includes("machServicePrefixes")
    );
  }
  return false;
}
