#!/bin/sh
set -eu
cd product
git checkout --detach "$1"
npm ci --ignore-scripts --no-audit --no-fund
npm ci --prefix coordinator --ignore-scripts --no-audit --no-fund
npm run format:check
node --test --test-reporter=spec coordinator/*.test.mjs scripts/*.test.mjs
if [ "${CANCELLATION_HOLD:-false}" = true ]; then
  printf 'Run %s.%s phase cancellation-hold (300 seconds)\n' "${GITHUB_RUN_ID:-local}" "${GITHUB_RUN_ATTEMPT:-local}"
  sleep 300
fi
