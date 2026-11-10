#!/bin/sh
# Check a commit subject against the operator style:
#   type(scope): lowercase imperative summary (#N)
# The scope and the (#N) suffix are optional; the scope is any short name.
set -eu
if [ "$#" -ne 1 ]; then
  echo "usage: $0 SUBJECT" >&2
  exit 2
fi
subject=$1

# Subjects git generates pass unchecked.
case "$subject" in
  "Merge "* | "Revert "*) exit 0 ;;
esac

# Autosquash prefixes pass; the subject that remains after the squash is the one that counts.
subject=${subject#fixup! }
subject=${subject#squash! }
subject=${subject#amend! }

max_length=90
pattern='^(feat|fix|test|docs|refactor|chore|ci)(\([^()[:space:]]+\))?: [a-z0-9`./_-][^[:space:]]*( [^[:space:]]+)*( \(#[0-9]+\))*$'

if [ "${#subject}" -le "$max_length" ] &&
  printf '%s\n' "$subject" | grep -E "$pattern" >/dev/null &&
  ! printf '%s\n' "$subject" | grep -E ' \(#[^)]*[^0-9)][^)]*\)$| \(#\)$' >/dev/null &&
  ! printf '%s\n' "$subject" | sed -E 's/( \(#[0-9]+\))+$//' | grep -E '\.$' >/dev/null; then
  exit 0
fi

echo "commit subject must match type(scope): lowercase summary, or type: lowercase summary" >&2
echo "optional ' (#N)' suffix, no trailing period, at most $max_length characters" >&2
echo "allowed types: feat, fix, test, docs, refactor, chore, ci" >&2
exit 1
