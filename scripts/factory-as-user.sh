#!/bin/bash
# The operator's wrapper: run a coordinator command as the factory user. It refuses `onboard`, which is the operator's
# own command (`npm run onboard`, ADR 0016).
#   scripts/factory-as-user.sh <run|explore|review> <owner/repo> [the command's own arguments...]
# It resolves the factory user's checkout of <owner/repo>, runs the coordinator from the factory user's
# checkout of relomy/software_factory through `sudo -u factory`, and always appends the unattended App writer
# arguments, so a manual run publishes as the App bot. Before any command it fast-forwards that software_factory
# checkout with an App installation token (scripts/factory-checkout-refresh.ts), and runs nothing when the refresh is
# refused. It runs nothing as the operator.
# Settings (not credentials), read from the operator's environment: FACTORY_APP_KEY_FILE (the key's path as the
# factory user sees it), FACTORY_APP_CLIENT_ID and FACTORY_APP_SLUG.
set -euo pipefail

usage() {
  echo "Usage: scripts/factory-as-user.sh <run|explore|review> <owner/repo> [arguments...]" >&2
}
refuse() {
  echo "factory-as-user: $1" >&2
  usage
  exit 2
}

[ "${1:-}" != onboard ] || refuse "onboarding is the operator's command, not the factory user's: run 'npm run onboard -- <owner/repo>' from your own account."
[ "$#" -ge 2 ] || refuse "a command and owner/repo are required."
command=$1
repository=$2
shift 2

case "$command" in
  run | explore | review) ;;
  *) refuse "unknown command '$command'." ;;
esac

# owner/repo only: two plain GitHub names, never a path.
if ! [[ "$repository" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]] || [[ "$repository" =~ (^|/)\.\.?(/|$) ]]; then
  refuse "expected owner/repo, not a path or another form."
fi

factory_home=${FACTORY_USER_HOME:-/Users/factory}
checkouts="$factory_home/.local/share/software-factory/checkouts"
coordinator_dir="$checkouts/relomy/software_factory"
tool_path=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin

# Run "$@" in the coordinator checkout as the factory user, with a fixed PATH. The script's exit status is the last
# command's.
as_factory() {
  sudo -n -u factory -H env "PATH=$tool_path" \
    sh -c 'cd "$1" && shift && exec "$@"' sh "$coordinator_dir" "$@"
}

for argument in "$@"; do
  case "$argument" in
    --repo | --repo=* | --unattended | --writer-app-* | --no-writers)
      refuse "'$argument' is set by the wrapper and cannot be passed."
      ;;
  esac
done
for name in FACTORY_APP_KEY_FILE FACTORY_APP_CLIENT_ID FACTORY_APP_SLUG; do
  [ -n "${!name:-}" ] || refuse "$name is not set."
done
app_args=(--writer-app-key-file "$FACTORY_APP_KEY_FILE"
  --writer-app-client-id "$FACTORY_APP_CLIENT_ID" --writer-app-slug "$FACTORY_APP_SLUG")

# A checkout cloned before the refresh existed cannot refresh itself: refuse with the one-time fix, not a module error.
# The probe always exits 0, so a failure here is sudo or the checkout directory, not a missing script.
if ! script=$(as_factory sh -c 'if [ -f "$1" ]; then echo present; else echo absent; fi' sh scripts/factory-checkout-refresh.ts); then
  echo "factory-as-user: could not run as the factory user in $coordinator_dir (sudo -n -u factory failed, or the checkout is missing); nothing ran." >&2
  exit 1
fi
if [ "$script" != present ]; then
  echo "factory-as-user: the factory user's software_factory checkout at $coordinator_dir has no scripts/factory-checkout-refresh.ts; update it once by hand (see coordinator/README.md, Run as the factory user); nothing ran." >&2
  exit 1
fi

# The code below runs from the factory user's checkout, so it must be GitHub's current main.
if ! as_factory node scripts/factory-checkout-refresh.ts "$coordinator_dir" "${app_args[@]}"; then
  echo "factory-as-user: the factory user's software_factory checkout was not refreshed; nothing ran." >&2
  exit 1
fi

as_factory node coordinator/cli.ts "$command" "$@" --repo "$checkouts/$repository" \
  --unattended "${app_args[@]}"
