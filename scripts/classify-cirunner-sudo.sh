#!/usr/bin/env bash
# Classify the C-locale output of the privileged sudo policy query.
set -euo pipefail
status=${1:?query exit status required}
output=$(cat)
if [[ ( "$status" == 0 || "$status" == 1 ) && "$output" =~ ^User\ cirunner\ is\ not\ allowed\ to\ run\ sudo\ on\ [^[:space:]]+\.$ ]]; then
  exit 0
fi
if [[ "$status" == 0 && "$output" == *"User cirunner may run the following commands on "* ]]; then
  echo "cirunner has sudo grants; stop and inspect sudoers locally." >&2
else
  echo "Could not establish absence of sudo grants; inspect the sudo policy query locally." >&2
fi
exit 1
