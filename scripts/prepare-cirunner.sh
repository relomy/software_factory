#!/usr/bin/env bash
# Unprivileged half of provisioning. Never run this as root.
set -euo pipefail
set +x

fail() { printf '%s\n' "$1" >&2; exit 1; }
mode=${1:-}
case "$mode" in
  --check|--prepare)
    archive=${2:-}
    digest=${3:-}
    [[ "$digest" =~ ^[a-fA-F0-9]{64}$ ]] || fail 'expected a SHA-256 from the official runner release'
    [[ -f "$archive" ]] || fail 'runner archive missing'
    actual=$(shasum -a 256 "$archive")
    [[ "${actual%% *}" == "$digest" ]] || fail 'runner archive checksum mismatch'
    [[ "$mode" != --check ]] || { echo 'Runner archive checksum verified.'; exit 0; }
    ;;
  --register|--identity|--verify|--probe) ;;
  *) fail 'usage: prepare-cirunner.sh --check ARCHIVE SHA256 | --prepare ARCHIVE SHA256 BUNDLE REVISION | --register | --verify' ;;
esac

[[ "$(uname -s)" == Darwin ]] || fail 'macOS required'
[[ "$(id -un)" == cirunner && "$HOME" == /Users/cirunner ]] || fail 'must run as cirunner with its own HOME'
[[ " $(id -Gn) " != *' admin '* ]] || fail 'cirunner must not be an administrator'
umask 077
cd "$HOME"
for path in .codex/auth.json .config/gh/hosts.yml .ssh/id_rsa .ssh/id_ed25519; do
  [[ ! -e "$path" && ! -L "$path" ]] || fail 'unexpected credential state; inspect locally without printing contents'
done
for tool in git node npm; do command -v "$tool" >/dev/null || fail "missing tool: $tool"; done
root=$HOME/actions-runner

case "$mode" in
  --identity)
    [[ ! -L "$root" && ! -L "$root/.runner" ]] || fail 'unexpected runner identity symlink'
    if [[ -e "$root/.runner" ]]; then cat "$root/.runner"; else printf 'null\n'; fi
    ;;
  --probe)
    result=$HOME/ci-provision/outer-probe-result
    [[ ! -e "$result" ]] || { echo 'Outer probe already attempted; preserve its result, do not tune/retry.'; cat "$result"; exit 0; }
    printf 'attempted; account isolation only until live acceptance\n' > "$result"
    canary=$HOME/ci-tmp/outer-probe-canary
    [[ ! -e "$canary" && ! -L "$canary" ]] || fail 'probe canary already exists'
    printf 'disposable\n' > "$canary"
    trap 'rm -f "$canary"' EXIT
    profile='(version 1)(allow default)(deny file-read* (literal "/Users/cirunner/ci-tmp/outer-probe-canary"))'
    # Establish a readable baseline, then denial inherited by the outer child,
    # and a real second sandbox-exec invocation. No model or real secrets.
    /bin/cat "$canary" >/dev/null
    if /usr/bin/sandbox-exec -p "$profile" /bin/bash -c \
      'if /bin/cat "$1" >/dev/null 2>&1; then exit 1; fi; /usr/bin/sandbox-exec -p "(version 1)(allow default)" /usr/bin/true' probe "$canary"; then
      printf 'compatibility passed; no outer profile adopted; live service/update/Actions checks required\n' > "$result"
    else
      printf 'compatibility failed; account isolation alone; no tuning\n' > "$result"
    fi
    cat "$result"
    ;;
  --prepare)
    bundle=${4:?bundle required}
    revision=${5:?revision required}
    [[ "$revision" =~ ^[a-f0-9]{40}$ ]] || fail 'expected pinned git revision'
    if [[ -e "$root" || -L "$root" ]]; then
      [[ ! -L "$root" && -f "$root/.ci-package-sha" && "$(cat "$root/.ci-package-sha")" == "$digest" ]] || fail 'existing runner is not this prepared package; inspect before retrying'
    else
      mkdir -m 700 "$root"
      tar -xzf "$archive" -C "$root"
      printf '%s\n' "$digest" > "$root/.ci-package-sha"
    fi
    mkdir -p "$HOME/ci-tmp" "$HOME/ci-logs"
    if [[ ! -e "$HOME/ci-checkout" ]]; then
      git clone --no-checkout "$bundle" "$HOME/ci-checkout"
      git -C "$HOME/ci-checkout" remote set-url origin https://github.com/relomy/software_factory.git
      git -C "$HOME/ci-checkout" checkout --detach "$revision"
    fi
    [[ "$(git -C "$HOME/ci-checkout" rev-parse HEAD)" == "$revision" ]] || fail 'checkout revision differs; preserve it and inspect before retrying'
    [[ -z "$(git -C "$HOME/ci-checkout" status --porcelain)" ]] || fail 'verification checkout is dirty'
    cp "$root/bin/runsvc.sh" "$root/runsvc.sh"
    chmod u+x "$root/runsvc.sh"
    echo 'Prepared package and pinned verification checkout; no registration or service start.'
    ;;
  --register)
    cd "$root"
    [[ ! -e .runner && ! -L .runner ]] || fail 'existing registration requires operator-side authenticated identity verification'
    # stdin is a pipe from the operator helper, never terminal echo or argv.
    # v2.338.2 CommandSettings consumes/removes this env var and masks token.
    IFS= read -r ACTIONS_RUNNER_INPUT_TOKEN || fail 'registration token input missing'
    [[ "$ACTIONS_RUNNER_INPUT_TOKEN" =~ ^[A-Za-z0-9_-]+$ ]] || fail 'invalid token input'
    export ACTIONS_RUNNER_INPUT_TOKEN
    exec ./config.sh --unattended --url https://github.com/relomy/software_factory --name software-factory-ci --labels software-factory-ci --work _work
    ;;
  --verify)
    cd "$HOME/ci-checkout"
    npm run setup
    npm run format:check
    npm test
    echo 'Inspect test output for real Seatbelt execution; this is not Actions acceptance.'
    ;;
esac
