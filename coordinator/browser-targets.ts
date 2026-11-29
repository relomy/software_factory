// Which reviews get browser validation: a host-side allowlist keyed by GitHub slug. It is coordinator code, and
// nothing is read from the repository under review, so a head cannot grant itself the browser (ADR 0012).
import { repositorySlug } from "./host-git.mjs";

export interface BrowserTarget {
  repository: string;
  // How to serve the head under review from fixtures only, bound to loopback.
  fixture: string;
  serverCommand: string;
}

// Keys are lower case: GitHub slugs are case-insensitive.
const TARGETS = new Map<string, BrowserTarget>([
  [
    "relomy/dk_dashboard",
    {
      repository: "relomy/dk_dashboard",
      fixture: "Dashboard mock fixtures (VITE_USE_MOCK=true)",
      serverCommand:
        "VITE_USE_MOCK=true node node_modules/vite/bin/vite.js --host 127.0.0.1",
    },
  ],
]);

// Only a standalone pull request review opts in: `reviewPullRequest` is set for `review --pr` and `run --review-pr`.
export function browserValidationTarget({
  repositoryPath,
  reviewPullRequest,
}: {
  repositoryPath?: string;
  reviewPullRequest?: unknown;
}) {
  if (reviewPullRequest === undefined || !repositoryPath) return undefined;
  let slug: string | undefined;
  try {
    slug = repositorySlug(repositoryPath);
  } catch {
    // No GitHub origin, so no slug to allow.
    return undefined;
  }
  return slug ? TARGETS.get(slug.toLowerCase()) : undefined;
}
