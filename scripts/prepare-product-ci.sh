#!/bin/sh
set -eu

# The child acknowledges its signal handlers before the parent releases it.
cancel=0
child=
released=0
stop() {
  [ "$cancel" -ne 0 ] || cancel=$1
  if [ "$released" -eq 1 ] && [ -n "$child" ]; then
    kill -TERM "$child" 2>/dev/null || :
  fi
}
trap 'stop 130' INT
trap 'stop 143' TERM
handoff() {
  while [ ! -e "$workspace/.handoff-ready" ] && kill -0 "$child" 2>/dev/null; do
    sleep 0.02
  done
  if [ -e "$workspace/.handoff-ready" ]; then
    if [ "$cancel" -ne 0 ]; then
      : > "$workspace/.handoff-cancel"
    else
      released=1
      : > "$workspace/.handoff-release"
      if [ "$cancel" -ne 0 ]; then kill -TERM "$child" 2>/dev/null || :; fi
    fi
  fi
  status=0
  while :; do
    wait "$child" || status=$?
    kill -0 "$child" 2>/dev/null || break
  done
}

if [ "${1:-}" = --run ]; then
  workspace=$2
  shift 2
  if [ "$cancel" -ne 0 ]; then rm -rf -- "$workspace"; exit "$cancel"; fi
  PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/task-workspace.mjs" --workspace "$workspace" sh "$GITHUB_WORKSPACE/scripts/manual-product-ci.sh" "$@" &
  supervisor=$!
  child=$supervisor
  handoff
  if [ ! -e "$workspace/.supervisor-owned" ]; then
    rm -rf -- "$workspace"
  fi
  [ "$cancel" -eq 0 ] || exit "$cancel"
  exit "$status"
fi

: "${PRODUCT_CHECKOUT_TOKEN:?product checkout token required}"
: "${RUNNER_TEMP:?runner temp required}"
workspace=$(mktemp -d "$RUNNER_TEMP/product-ci-XXXXXXXX")
cleanup() { rm -rf -- "$workspace"; }
trap cleanup EXIT
GIT_CONFIG_COUNT=1
GIT_CONFIG_KEY_0="http.${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git.extraheader"
GIT_CONFIG_VALUE_0="AUTHORIZATION: basic $(printf 'x-access-token:%s' "$PRODUCT_CHECKOUT_TOKEN" | base64 | tr -d '\n')"
export GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0
if [ "${CREDENTIAL_PROBE:-false}" = true ]; then
  CREDENTIAL_PROBE_MARKER=$(node "$GITHUB_WORKSPACE/scripts/credential-probe.mjs" --capture "$workspace") || { printf 'supervisor fail\nproduct fail\n'; exit 1; }
  export CREDENTIAL_PROBE_MARKER
fi
[ "$cancel" -eq 0 ] || exit "$cancel"
PREPARE_HANDOFF=1 node "$GITHUB_WORKSPACE/scripts/clone-product.mjs" "${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}.git" "$workspace/product" &
clone=$!
child=$clone
handoff
if [ ! -e "$workspace/.clone-stopped" ]; then
  trap - EXIT
  printf 'Clone state unknown; retained workspace %s\n' "$workspace" >&2
  [ "$status" -ne 0 ] || status=1
fi
[ "$cancel" -eq 0 ] || exit "$cancel"
[ "$status" -eq 0 ] || exit "$status"
trap 'exit 130' INT
trap 'exit 143' TERM
[ "$cancel" -eq 0 ] || exit "$cancel"
rm -f -- "$workspace/.handoff-ready" "$workspace/.handoff-release" "$workspace/.handoff-cancel" "$workspace/.clone-stopped"
unset PRODUCT_CHECKOUT_TOKEN GIT_CONFIG_COUNT GIT_CONFIG_KEY_0 GIT_CONFIG_VALUE_0 PREPARE_HANDOFF
exec env -u PRODUCT_CHECKOUT_TOKEN -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 /bin/sh "$GITHUB_WORKSPACE/scripts/prepare-product-ci.sh" --run "$workspace" "$@"
