// The issue fields an Explore prompt renders in `<issue-data>`: the few a reader can use. The body is left to
// `{{request}}`, which already shows it once, and the REST API's URL, node id, avatar and reaction fields are dropped.
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function summarizeIssue(issue: unknown): Record<string, unknown> {
  if (typeof issue !== "object" || issue === null) return {};
  const raw = issue as Record<string, unknown>;
  const user = raw.user as { login?: unknown } | null | undefined;
  const labels = Array.isArray(raw.labels)
    ? raw.labels
        .map((label: string | { name?: unknown } | null) =>
          typeof label === "string" ? label : label?.name,
        )
        .filter((name): name is string => typeof name === "string")
    : undefined;
  const author = {
    login: text(user?.login),
    association: text(raw.author_association),
  };
  const summary = {
    number: raw.number,
    title: raw.title,
    state: raw.state,
    labels,
    author: author.login || author.association ? author : undefined,
    created_at: raw.created_at,
    updated_at: raw.updated_at,
    html_url: raw.html_url,
  };
  return Object.fromEntries(
    Object.entries(summary).filter(([, value]) => value !== undefined),
  );
}
