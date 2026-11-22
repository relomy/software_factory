import { parseIssueReferences } from "../pr-issue-references.mjs";

// Typecheck-only fixture; nothing imports it. It proves a `.ts` file sees the
// real signature of a `.mjs` export (`tsconfig.scripts.json` sets `allowJs`).
// - `allowJs` off: the import above fails with TS7016, so `npm run typecheck` fails.
// - Export typed `any` (or the call fixed): the directive below is unused, which
//   TypeScript reports as TS2578, so `npm run typecheck` fails.
// @ts-expect-error TS2322: the export returns an array of references, not a string
export const wrongCall: string = parseIssueReferences("Closes #1");
