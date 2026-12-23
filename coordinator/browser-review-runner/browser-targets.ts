// Which reviews get browser validation: a host-side allowlist keyed by GitHub slug. It is coordinator code, and
// nothing is read from the repository under review, so a head cannot grant itself the browser (ADR 0014).
import { repositorySlug } from "../host-git.ts";

export interface BrowserTarget {
  repository: string;
  // How to serve the head under review from fixtures only, bound to loopback.
  fixture: string;
  serverCommand: string;
  // The paths whose change requires screenshots (visual-evidence.ts): a directory ends in `/`, a filename prefix ends
  // in `*` (`src/lib/live*`), and any other entry is one exact file. A `*` anywhere else matches literally, so a
  // test over the allowlist rejects it. A target repository's own document lists the same paths, so keep both lists the
  // same: dk_dashboard's is `docs/TESTING.md`, "Before claiming completion", item 6, and nba_sheet's is its `docs/TESTING.md`,
  // which a separate PR adds. The other targets have no such list.
  uiPaths: string[];
}

// Keys are lower case: GitHub slugs are case-insensitive.
const TARGETS = new Map<string, BrowserTarget>([
  [
    "relomy/nba_sheet",
    {
      repository: "relomy/nba_sheet",
      fixture:
        "nba_sheet synthetic example slate (Vite dev server, /api answers 404)",
      serverCommand: "node node_modules/vite/bin/vite.js --host 127.0.0.1",
      uiPaths: [
        "web/src/",
        "web/public/",
        "web/fixtures/synthetic-example-snapshot.json",
        "index.html",
        "vite.config.ts",
      ],
    },
  ],
  [
    "relomy/fantasyfootballtracker",
    {
      repository: "relomy/FantasyFootballTracker",
      fixture: "FantasyFootballTracker synthetic fixtures (Vite mock mode)",
      serverCommand: "npm --prefix web run dev:mock -- --host 127.0.0.1",
      uiPaths: [
        "web/src/",
        "web/public/",
        "web/index.html",
        "web/vite.config.ts",
        "web/.env.mock",
      ],
    },
  ],
  [
    "relomy/dk_dashboard",
    {
      repository: "relomy/dk_dashboard",
      fixture: "Dashboard mock fixtures (VITE_USE_MOCK=true)",
      serverCommand:
        "VITE_USE_MOCK=true node node_modules/vite/bin/vite.js --host 127.0.0.1",
      uiPaths: [
        "src/components/",
        "src/routes/",
        "src/App.css",
        "src/tailwind.css",
        "src/lib/live*",
        "src/lib/playerCardView.ts",
      ],
    },
  ],
  [
    "relomy/factory_ops",
    {
      repository: "relomy/factory_ops",
      fixture: "Dashboard fixture server (npm run dashboard:fixture)",
      // The server binds 127.0.0.1 itself, takes only `--port` (default: a free port) and prints its URL.
      serverCommand: "node tools/dashboard-fixture.ts",
      // The dashboard's sources and its fixture server and data, before and after the dashboard's planned move.
      uiPaths: [
        "scripts/dashboard*",
        "scripts/run-drilldown*",
        "scripts/transcript.ts",
        "dashboard/",
        "tools/dashboard-*",
        "tools/fixtures/dashboard/",
      ],
    },
  ],
]);

// A standalone pull request review and the review within an implementation run opt in the same way.
export function browserValidationTarget({
  repositoryPath,
}: {
  repositoryPath?: string;
}) {
  if (!repositoryPath) return undefined;
  let slug: string | undefined;
  try {
    slug = repositorySlug(repositoryPath);
  } catch {
    // No GitHub origin, so no slug to allow.
    return undefined;
  }
  return slug ? TARGETS.get(slug.toLowerCase()) : undefined;
}
