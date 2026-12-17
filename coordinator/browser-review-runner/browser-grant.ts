// What browser validation adds to a sandbox's options: one Mach service namespace, the provisioned tooling read-only and the
// path Playwright finds its browser at. Chromium's parent and helper processes meet through a Mach service named
// after the parent's pid, so the grant is by name prefix. It holds sandbox-wide for matching names, which is why it goes
// on a review-only sandbox and never on the shared model sandbox (ADR 0014).
import { seatbelt } from "@ai-hero/sandcastle/sandboxes/seatbelt";
import type { BrowserTools } from "../browser-tools.ts";

export const CHROMIUM_RENDEZVOUS_PREFIX =
  "org.chromium.Chromium.MachPortRendezvousServer.";

// A dot-terminated namespace of at least three labels, no profile text. Sandcastle's own check refuses profile text
// but accepts `com.apple.*`, so the namespace floor lives here and runs before a name reaches Sandcastle.
const NAMESPACE = /^(?:[A-Za-z0-9_-]+\.){3,}$/u;

export interface MachServiceGrant {
  register: string[];
  lookup: string[];
}

export function machServiceGrant(prefix: unknown): MachServiceGrant {
  if (typeof prefix !== "string" || !NAMESPACE.test(prefix))
    throw new TypeError(
      `A Mach service grant must be a dot-terminated namespace of at least three labels, got ${JSON.stringify(prefix)}.`,
    );
  return { register: [`${prefix}*`], lookup: [`${prefix}*`] };
}

export interface GrantableOptions {
  env?: Record<string, string>;
  mounts?: { hostPath: string; sandboxPath: string; readonly?: boolean }[];
}

export function grantBrowser<Options extends GrantableOptions>(
  options: Options,
  tools: BrowserTools,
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
    machServices: machServiceGrant(CHROMIUM_RENDEZVOUS_PREFIX),
  };
}

// A Sandcastle older than 0.15.0 ignores `machServices`, which would lose the grant silently. The native option
// refuses a bare `*` before it looks at the host, so offering one tells whether the option is understood.
export function sandcastleSupportsGrant(
  provider: (options: {
    machServices: { lookup: string[] };
  }) => unknown = seatbelt,
) {
  try {
    provider({ machServices: { lookup: ["*"] } });
  } catch (error) {
    return error instanceof Error && error.message.includes("machServices");
  }
  return false;
}
