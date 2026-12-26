// The one `owner/repo` validator shared by the forwarded-request receiver (`scripts/forwarded-request.ts`), the
// onboarding command (`scripts/onboard-cli.ts`, `scripts/onboard/refresh.ts`) and the run report (`scripts/run-report.ts`).

// GitHub's owner and repository name rules. The name also places the standard checkout and goes into gh's arguments
// and API paths, so `.` and `..` are refused, and an owner never starts with `-`.
const REPOSITORY =
  /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}\/(?!\.{1,2}$)[\w.-]{1,100}$/u;

/** Whether `value` is a well-formed `owner/repo`. */
export function isRepositoryName(value: string) {
  return REPOSITORY.test(value);
}
