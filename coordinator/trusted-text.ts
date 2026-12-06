// The one policy for who may write text an agent reads. Issue and pull request text written by anyone else is dropped
// before a model sees it, and a request written by anyone else is refused. Every path that hands such text to a
// model calls this module; none restates the rule.
//
// An author is trusted when GitHub's `author_association` is OWNER or COLLABORATOR, or when it is the factory's own
// App. The App's comments carry association NONE, so its identity is the login of the run's `github-app` writer
// (`<slug>[bot]`, which a user account can never have). `gh issue view` has no association for the issue itself, so
// every path reads the REST shape (`user.login`, `author_association`).

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "COLLABORATOR"]);
// A GitHub login, with the `[bot]` suffix an App's account has; anything else is never echoed into a report.
const REPORTABLE_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/u;

/** Who wrote a piece of text and how GitHub relates them to the repository; either may be absent. */
export interface TextAuthor {
  login?: string | null;
  association?: string | null;
}

/** What the run knows about its own identity: the App's login, when the run writes as the App. */
export interface TrustPolicy {
  appLogin?: string | undefined;
}

/** What `keepTrusted` dropped: how many entries, and by whom. Never any text. */
export interface DroppedText {
  count: number;
  authors: { login: string; count: number }[];
}

/** An issue, pull request, comment or review as the REST API returns it. */
interface RestEntry {
  user?: { login?: string | null } | null;
  author_association?: string | null;
}

/** The author of a REST entry. */
export function restAuthor(entry: RestEntry | null | undefined): TextAuthor {
  return {
    login: entry?.user?.login,
    association: entry?.author_association,
  };
}

/** The login a run writes as, when it writes as the App; other writer modes give no App identity. */
export function appLoginOf(
  identity: { mode: string; login?: string | null } | null | undefined
): string | undefined {
  return identity?.mode === "github-app" && identity.login
    ? identity.login
    : undefined;
}

export function isTrustedAuthor(
  author: TextAuthor | null | undefined,
  { appLogin }: TrustPolicy
): boolean {
  if (author?.association && TRUSTED_ASSOCIATIONS.has(author.association))
    return true;
  return Boolean(
    appLogin && author?.login === appLogin && appLogin.endsWith("[bot]")
  );
}

/** The entries by trusted authors, and a count of the rest by author. */
export function keepTrusted<T>(
  entries: readonly T[],
  authorOf: (entry: T) => TextAuthor | null | undefined,
  policy: TrustPolicy
): { kept: T[]; dropped: DroppedText } {
  const kept: T[] = [];
  const counts = new Map<string, number>();
  let count = 0;
  for (const entry of entries) {
    const author = authorOf(entry);
    if (isTrustedAuthor(author, policy)) {
      kept.push(entry);
      continue;
    }
    count++;
    const login = reportableLogin(author?.login);
    counts.set(login, (counts.get(login) ?? 0) + 1);
  }
  return {
    kept,
    dropped: {
      count,
      authors: [...counts].map(([login, n]) => ({ login, count: n })),
    },
  };
}

function reportableLogin(login: string | null | undefined): string {
  return login && REPORTABLE_LOGIN.test(login) ? login : "(unknown)";
}

/** One line for the run's output, or undefined when nothing was dropped. `source` names where the text was read. */
export function describeDropped(
  source: string,
  dropped: DroppedText
): string | undefined {
  if (dropped.count === 0) return undefined;
  const authors = dropped.authors
    .map(({ login, count }) => `${login} (${count})`)
    .join(", ");
  return `Dropped ${dropped.count} ${dropped.count === 1 ? "comment" : "comments"} from untrusted authors on ${source}: ${authors}`;
}

/** Writes the drop to the run's output (stderr), where Actions logs it. */
export function reportDropped(
  source: string,
  dropped: DroppedText,
  write: (line: string) => void = (line) => console.error(line)
): void {
  const line = describeDropped(source, dropped);
  if (line) write(line);
}

/** A request, or text a request stands on, written by an author the factory does not trust. */
export class UntrustedAuthorError extends Error {
  declare code: string;

  constructor(message: string) {
    super(message);
    this.name = "UntrustedAuthorError";
    this.code = "untrusted-author";
  }
}

/** Refuses the request when the issue or pull request itself was written by an untrusted author. */
export function assertTrustedRequestAuthor(
  target: string,
  author: TextAuthor,
  policy: TrustPolicy
): void {
  if (isTrustedAuthor(author, policy)) return;
  throw new UntrustedAuthorError(
    `${target} was written by ${reportableLogin(author.login)}, who is not an owner, a collaborator or the factory's App; the factory runs only requests written by trusted authors`
  );
}
